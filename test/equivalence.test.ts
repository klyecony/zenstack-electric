/**
 * Compares the generated Electric filters with ZenStack's own policy
 * enforcement on a real Postgres (PGlite, in-process): for every model and
 * several users, running our `where` as SQL must return exactly the rows that
 * `findMany` returns through the policy plugin.
 */
import { PGlite } from '@electric-sql/pglite'
import { ZenStackClient, type ClientContract } from '@zenstackhq/orm'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import { PGliteDialect } from 'kysely-pglite-dialect'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { AccessError, createReadAccess } from '../src/index.js'
import { schema } from './fixtures/generated/schema.js'

const MODELS = ['User', 'Project', 'Task', 'Comment', 'Doc', 'Team', 'TeamLead', 'FolderItem', 'Locked'] as const

const USERS: Record<string, Record<string, unknown> | null> = {
  u1: { id: 'u1', teamId: 't1', role: 'member' },
  u2: { id: 'u2', teamId: 't2', role: 'member' },
  admin: { id: 'u5', teamId: 't1', role: 'admin' },
  noTeam: { id: 'u3' },
  stranger: { id: 'nobody', teamId: 'none', role: 'member' },
  anonymous: null,
}

let pg: PGlite
let db: ClientContract<typeof schema>

/** small deterministic PRNG so failures are reproducible */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}

beforeAll(async () => {
  pg = new PGlite()
  db = new ZenStackClient(schema, { dialect: new PGliteDialect(pg) })
  await db.$pushSchema()

  const rand = rng(42)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const maybe = <T>(value: T, p = 0.3): T | null => (rand() < p ? null : value)

  const userIds = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']
  for (const id of userIds) {
    await db.user.create({
      data: { id, teamId: pick(['t1', 't2']), name: pick(['x', 'y']), email: `${id}@x`, secret: 's', phone: maybe('1') },
    })
  }
  const projectIds: string[] = []
  for (let i = 0; i < 10; i++) {
    const id = `p${i}`
    projectIds.push(id)
    await db.project.create({ data: { id, ownerId: pick(userIds), published: rand() < 0.3 } })
  }
  const taskIds: string[] = []
  for (let i = 0; i < 25; i++) {
    const id = `t${i}`
    taskIds.push(id)
    await db.task.create({ data: { id, projectId: pick(projectIds), title: pick(['x', 'y', 'z']) } })
  }
  for (let i = 0; i < 40; i++) {
    await db.comment.create({ data: { id: `c${i}`, taskId: pick(taskIds), body: 'b' } })
  }
  for (let i = 0; i < 30; i++) {
    await db.doc.create({
      data: {
        id: `d${i}`,
        ownerId: maybe(pick(userIds)),
        archived: rand() < 0.3 ? null : rand() < 0.5,
        status: pick(['draft', 'public', 'shared']),
      },
    })
  }
  for (let i = 0; i < 8; i++) {
    await db.team.create({ data: { id: `team${i}`, name: 'n' } })
    if (rand() < 0.6) await db.teamLead.create({ data: { id: `lead${i}`, teamId: `team${i}`, userId: pick(userIds) } })
  }
  await db.folder.create({ data: { id: 'f1' } })
  await db.folderItem.create({ data: { id: 'fi1', folderId: 'f1', name: 'x' } })
  await db.locked.create({ data: { id: 'l1' } })
})

afterAll(async () => {
  await pg?.close()
})

const access = createReadAccess(schema)

async function viaZenStack(model: string, auth: Record<string, unknown> | null): Promise<string[]> {
  const policyDb = db.$use(new PolicyPlugin())
  const client = auth ? policyDb.$setAuth(auth as never) : policyDb.$setAuth(undefined)
  const delegate = (client as unknown as Record<string, { findMany: (args: unknown) => Promise<{ id: string }[]> }>)[
    model[0]!.toLowerCase() + model.slice(1)
  ]!
  const rows = await delegate.findMany({ select: { id: true } })
  return rows.map((r) => r.id).sort()
}

async function viaFilter(model: string, auth: Record<string, unknown> | null): Promise<string[] | 'unsupported'> {
  let shape
  try {
    shape = access.resolve(model, auth, model === 'User' ? { select: ['name'] } : {})
  } catch (err) {
    if (err instanceof AccessError && err.code === 'DENIED') return []
    if (err instanceof AccessError && err.code === 'UNSUPPORTED') return 'unsupported'
    throw err
  }
  const sql = `SELECT "id" FROM ${shape.table}${shape.where ? ` WHERE ${shape.where}` : ''}`
  const result = await pg.query<{ id: string }>(sql, shape.params)
  return result.rows.map((r) => r.id).sort()
}

describe('filters return the same rows as ZenStack', () => {
  for (const model of MODELS) {
    for (const [name, auth] of Object.entries(USERS)) {
      test(`${model} as ${name}`, async () => {
        const actual = await viaFilter(model, auth)
        if (actual === 'unsupported') return // refused, never guessed
        const expected = await viaZenStack(model, auth)
        expect(actual).toEqual(expected)
      })
    }
  }
})

test('the fixture data is not trivial', async () => {
  // guard against a seed where every comparison is vacuous
  const counts = await Promise.all(MODELS.map((m) => viaZenStack(m, USERS.u1!)))
  expect(counts.filter((ids) => ids.length > 0).length).toBeGreaterThan(4)
})

describe('client filters narrow the policy', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['Task', { projectId: 'p1' }],
    ['Task', { title: { in: ['x', 'z'] } }],
    ['Doc', { ownerId: null }],
    ['Doc', { status: 'public', archived: false }],
    ['Project', { published: true }],
  ]
  for (const [model, where] of cases) {
    for (const user of ['u1', 'admin', 'anonymous'] as const) {
      test(`${model} ${JSON.stringify(where)} as ${user}`, async () => {
        const auth = USERS[user]!
        let actual: string[]
        try {
          const shape = access.resolve(model, auth, { where })
          const sql = `SELECT "id" FROM ${shape.table}${shape.where ? ` WHERE ${shape.where}` : ''}`
          actual = (await pg.query<{ id: string }>(sql, shape.params)).rows.map((r) => r.id).sort()
        } catch (err) {
          if (err instanceof AccessError && err.code === 'DENIED') actual = []
          else throw err
        }
        const policyDb = db.$use(new PolicyPlugin())
        const client = auth ? policyDb.$setAuth(auth as never) : policyDb.$setAuth(undefined)
        const delegate = (client as unknown as Record<string, { findMany: (a: unknown) => Promise<{ id: string }[]> }>)[
          model[0]!.toLowerCase() + model.slice(1)
        ]!
        const zenWhere = Object.fromEntries(
          Object.entries(where).map(([k, v]) => [k, v === null ? null : v]),
        )
        const expected = (await delegate.findMany({ where: zenWhere, select: { id: true } })).map((r) => r.id).sort()
        expect(actual).toEqual(expected)
      })
    }
  }
})
