/**
 * Compares the generated Electric filters with ZenStack's own policy
 * enforcement on a real Postgres (PGlite, in-process): for every model and
 * several users, running our `where` as SQL must return exactly the rows that
 * `findMany` returns through the policy plugin.
 *
 * This checks the meaning of the filters. Whether Electric accepts the SQL is
 * checked in test/electric.
 */
import { PGlite } from '@electric-sql/pglite'
import { ZenStackClient } from '@zenstackhq/orm'
import { PGliteDialect } from 'kysely-pglite-dialect'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { AccessError, createReadAccess } from '../src/index.js'
import { schema } from './fixtures/generated/schema.js'
import {
  defaultSelect,
  FILTER_CASES,
  idFields,
  JOIN_TABLES_SQL,
  MODELS,
  rowKey,
  seed,
  USERS,
  zenStackKeys,
  type Auth,
  type Db,
} from './fixtures/seed.js'

let pg: PGlite
let db: Db

beforeAll(async () => {
  pg = new PGlite()
  db = new ZenStackClient(schema, { dialect: new PGliteDialect(pg) })
  await db.$pushSchema()
  await pg.exec(JOIN_TABLES_SQL)
  await seed(db)
})

afterAll(async () => {
  await pg?.close()
})

const access = createReadAccess(schema)

async function viaFilter(model: string, auth: Auth, where?: Record<string, unknown>): Promise<string[]> {
  let shape
  try {
    const select = defaultSelect(model)
    shape = access.resolve(model, auth, { ...(select ? { select } : {}), ...(where ? { where } : {}) })
  } catch (err) {
    if (err instanceof AccessError && err.code === 'DENIED') return []
    throw err
  }
  // every parameter must be used, and numbered without gaps
  const used = new Set([...(shape.where ?? '').matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))
  expect([...used].sort((a, b) => a - b)).toEqual(shape.params.map((_, i) => i + 1))

  const columns = idFields(model).map((f) => `"${f}"`).join(', ')
  const sql = `SELECT ${columns} FROM ${shape.table}${shape.where ? ` WHERE ${shape.where}` : ''}`
  const result = await pg.query<Record<string, unknown>>(sql, shape.params)
  return result.rows.map((r) => rowKey(model, r)).sort()
}

describe('filters return the same rows as ZenStack', () => {
  for (const model of MODELS) {
    for (const [name, auth] of Object.entries(USERS)) {
      test(`${model} as ${name}`, async () => {
        expect(await viaFilter(model, auth)).toEqual(await zenStackKeys(db, model, auth))
      })
    }
  }
})

describe('client filters narrow the policy', () => {
  for (const [model, where] of FILTER_CASES) {
    for (const user of ['u1', 'admin', 'anonymous'] as const) {
      test(`${model} ${JSON.stringify(where)} as ${user}`, async () => {
        expect(await viaFilter(model, USERS[user]!, where)).toEqual(await zenStackKeys(db, model, USERS[user]!, where))
      })
    }
  }
})

describe('the fixture data exercises the policies', () => {
  // A comparison proves little when both sides are empty, or when every user gets the same rows.
  for (const model of MODELS) {
    if (model === 'Locked') continue // no read rule at all: always empty
    test(`${model}: users see different, non-empty sets`, async () => {
      const sets = await Promise.all(Object.values(USERS).map((auth) => zenStackKeys(db, model, auth)))
      expect(sets.some((keys) => keys.length > 0)).toBe(true)
      if (model !== 'TeamLead' && model !== 'FolderItem' && model !== 'Folder') {
        expect(new Set(sets.map((keys) => keys.join(','))).size).toBeGreaterThan(1)
      }
    })
  }
})
