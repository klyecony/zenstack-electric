/**
 * Test harness for a real Electric (see docker-compose.yml):
 * the fixture schema is pushed into the Docker Postgres, and shapes are read
 * through `electricHandler`, exactly as an app would serve them.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ZenStackClient } from '@zenstackhq/orm'
import { PostgresDialect } from '@zenstackhq/orm/dialects/postgres'
import type { ModelDef } from '@zenstackhq/schema'
import { Shape, ShapeStream } from '@electric-sql/client'
import pg from 'pg'
import { createElectricClient, mergeShapeRows } from '../../src/client/index.js'
import { electricHandler } from '../../src/server/index.js'
import { schema } from '../fixtures/generated/schema.js'
import { JOIN_TABLES_SQL, seed, type Auth, type Db } from '../fixtures/seed.js'

export const ELECTRIC_URL = process.env.ELECTRIC_URL ?? 'http://localhost:30019'
export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:54329/electric'

const FIXTURE_SCHEMA = join(import.meta.dirname, '..', 'fixtures', 'schema.zmodel')

/** URL the fake "app" is served at; requests to it are answered by the handler in-process. */
export const APP_URL = 'http://app.test/api/electric'

export type Harness = {
  db: Db
  pool: pg.Pool
  /** `fetch` for one user: answers shape requests through `electricHandler`. */
  fetchAs(auth: Auth): typeof fetch
  /** Reads a shape to the end and returns its rows, or the handler's error status. */
  read(auth: Auth, query: Record<string, string>): Promise<{ status: number; rows: Record<string, unknown>[]; code?: string }>
  close(): Promise<void>
}

export async function createHarness(): Promise<Harness> {
  await assertElectricIsUp()

  const pool = new pg.Pool({ connectionString: DATABASE_URL })
  const db: Db = new ZenStackClient(schema, { dialect: new PostgresDialect({ pool }) })
  await resetDatabase(pool, db)
  await seed(db)

  const handlers = new Map<string, (request: Request) => Promise<Response>>()
  const handlerFor = (auth: Auth) => {
    const key = JSON.stringify(auth)
    let handler = handlers.get(key)
    if (!handler) {
      handler = electricHandler({ schema, getAuth: () => auth, electricUrl: ELECTRIC_URL, onUnreadableModels: () => {} })
      handlers.set(key, handler)
    }
    return handler
  }

  const fetchAs = (auth: Auth): typeof fetch => {
    const handler = handlerFor(auth)
    return (input, init) => handler(new Request(input as RequestInfo, init))
  }

  return {
    db,
    pool,
    fetchAs,
    async read(auth, query) {
      const doFetch = fetchAs(auth)
      const rows = new Map<string, Record<string, unknown>>()
      let offset = '-1'
      let handle: string | undefined
      for (let i = 0; i < 50; i++) {
        const url = new URL(APP_URL)
        for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
        url.searchParams.set('offset', offset)
        if (handle) url.searchParams.set('handle', handle)
        const res = await doFetch(url)
        if (res.status === 409) {
          // "must refetch": the shape was rotated (e.g. after TRUNCATE); start over with the new handle
          handle = res.headers.get('electric-handle') ?? undefined
          offset = '-1'
          rows.clear()
          continue
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string; errors?: unknown }
          if (res.status >= 500 || (res.status === 400 && !body.code)) {
            throw new Error(`Electric rejected the shape (${res.status}): ${JSON.stringify(body)}`)
          }
          return { status: res.status, rows: [], ...(body.code ? { code: body.code } : {}) }
        }
        handle = res.headers.get('electric-handle') ?? undefined
        offset = res.headers.get('electric-offset') ?? offset
        const messages = (await res.json()) as { key?: string; value?: Record<string, unknown>; headers: { operation?: string } }[]
        for (const msg of messages) {
          if (!msg.key) continue
          if (msg.headers.operation === 'delete') rows.delete(msg.key)
          else rows.set(msg.key, { ...rows.get(msg.key), ...msg.value })
        }
        if (res.headers.has('electric-up-to-date')) return { status: 200, rows: [...rows.values()] }
      }
      throw new Error('shape did not become up to date')
    },
    async close() {
      await pool.end()
    },
  }
}

/**
 * Creates the tables on first use and empties them afterwards. The tables are
 * never dropped while Electric runs: it would keep serving shapes of the old
 * tables and miss changes to the new ones. TRUNCATE is something Electric
 * handles (it rotates the affected shapes).
 */
async function resetDatabase(pool: pg.Pool, db: Db): Promise<void> {
  const version = createHash('sha1').update(readFileSync(FIXTURE_SCHEMA)).digest('hex')
  const exists = await pool.query(`SELECT to_regclass('public._fixture') AS t`)
  if (!exists.rows[0].t) {
    await db.$pushSchema()
    await pool.query(JOIN_TABLES_SQL)
    await pool.query(`CREATE TABLE _fixture (version text NOT NULL)`)
    await pool.query(`INSERT INTO _fixture VALUES ($1)`, [version])
    return
  }
  const current = await pool.query(`SELECT version FROM _fixture`)
  if (current.rows[0]?.version !== version) {
    throw new Error(
      'The fixture schema changed since the test database was created. ' +
        'Start from scratch: npm run electric:down && npm run electric:up',
    )
  }
  const models: Record<string, ModelDef> = schema.models
  const tables = Object.entries(models).map(([model, def]) => {
    const value = def.attributes?.find((a) => a.name === '@@map')?.args?.[0]?.value
    return `"${value && value.kind === 'literal' ? value.value : model}"`
  })
  await pool.query(`TRUNCATE ${tables.join(', ')}, "_PostToTag" CASCADE`)
}

/**
 * Reads a model the way an app does: every part through the real Electric
 * client (which parses values and renames columns), then merged.
 * Returns `[]` when the user may not read the model at all.
 */
export async function readModel(
  h: Harness,
  auth: Auth,
  model: string,
  args: { select?: Record<string, true>; where?: Record<string, unknown> } = {},
): Promise<Record<string, unknown>[]> {
  const electric = createElectricClient(schema, { url: APP_URL, fetchClient: h.fetchAs(auth) })
  const parts = electric.shapeOptions(model as never, args as never)

  // the Electric client retries on errors; ask once by hand to see a refusal
  const probe = await h.read(auth, parts[0].options.params as Record<string, string>)
  if (probe.code === 'DENIED') return []
  if (probe.status !== 200) throw new Error(`reading ${model} failed: ${probe.status} ${probe.code ?? ''}`)

  const rowsByPart = await Promise.all(
    parts.map(async (part) => {
      const abort = new AbortController()
      const shape = new Shape(
        new ShapeStream({
          ...part.options,
          signal: abort.signal,
          onError: (error) => {
            throw new Error(`part ${part.name} of ${model} failed: ${String(error)}`)
          },
        }),
      )
      try {
        return (await Promise.race([
          shape.rows,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`part ${part.name} of ${model} timed out`)), 15_000)),
        ])) as Record<string, unknown>[]
      } finally {
        abort.abort()
      }
    }),
  )
  return mergeShapeRows(parts, rowsByPart) as Record<string, unknown>[]
}

async function assertElectricIsUp(): Promise<void> {
  try {
    const res = await fetch(`${ELECTRIC_URL}/v1/health`, { signal: AbortSignal.timeout(3000) })
    if (res.ok) return
  } catch {
    // fall through
  }
  throw new Error(`Electric is not reachable at ${ELECTRIC_URL}. Start it with: npm run electric:up`)
}

/** Polls until `check` passes or the timeout is reached, then runs it once more so its error surfaces. */
export async function eventually(check: () => void | Promise<void>, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      await check()
      return
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  await check()
}
