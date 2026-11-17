/**
 * Compares what the generated shapes deliver with ZenStack's own policy
 * enforcement on a real Postgres (PGlite, in-process). For every model and
 * several users, the parts of the model are read with our `where` as SQL,
 * merged, and must equal the rows `findMany` returns through the policy
 * plugin: the same rows, with the same values in every field.
 *
 * This checks the meaning of the filters. Whether Electric accepts the SQL is
 * checked in test/electric.
 */
import { PGlite } from '@electric-sql/pglite'
import { ZenStackClient } from '@zenstackhq/orm'
import { PGliteDialect } from 'kysely-pglite-dialect'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { AccessError, columnMap, createReadAccess, mergeParts, withEmptyLists } from '../src/index.js'
import { schema } from './fixtures/generated/schema.js'
import { comparable, FILTER_CASES, JOIN_TABLES_SQL, MODELS, seed, USERS, zenStackRows, type Auth, type Db } from './fixtures/seed.js'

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

/** Reads every part of the model with the generated filter and merges them, as a client would. */
async function viaShapes(model: string, auth: Auth, where?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const parts = access.parts(model)
  const rowsByPart: Record<string, unknown>[][] = []
  for (const [index, part] of parts.entries()) {
    let shape
    try {
      shape = access.resolve(model, auth, { part: part.name, ...(index === 0 && where ? { where } : {}) })
    } catch (err) {
      if (err instanceof AccessError && err.code === 'DENIED') return []
      throw err
    }
    // every parameter must be used, and numbered without gaps
    const used = new Set([...(shape.where ?? '').matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))
    expect([...used].sort((a, b) => a - b)).toEqual(shape.params.map((_, i) => i + 1))

    const sql = `SELECT ${shape.columns.map((c) => `"${c}"`).join(', ')} FROM ${shape.table}${shape.where ? ` WHERE ${shape.where}` : ''}`
    const result = await pg.query<Record<string, unknown>>(sql, shape.params)
    const names = columnMap(schema, part.model)
    // what the client does with each row: field names instead of column names, and [] for NULL lists
    rowsByPart.push(
      result.rows.map((row) => withEmptyLists(part, Object.fromEntries(Object.entries(row).map(([column, value]) => [names[column] ?? column, value])))),
    )
  }
  return comparable(model, mergeParts(parts, rowsByPart))
}

describe('shapes deliver the same rows as ZenStack', () => {
  for (const model of MODELS) {
    for (const [name, auth] of Object.entries(USERS)) {
      test(`${model} as ${name}`, async () => {
        expect(await viaShapes(model, auth)).toEqual(await zenStackRows(db, model, auth))
      })
    }
  }
})

describe('client filters narrow the policy', () => {
  for (const [model, where] of FILTER_CASES) {
    for (const user of ['u1', 'admin', 'anonymous'] as const) {
      test(`${model} ${JSON.stringify(where)} as ${user}`, async () => {
        expect(await viaShapes(model, USERS[user]!, where)).toEqual(await zenStackRows(db, model, USERS[user]!, where))
      })
    }
  }
})

describe('the fixture data exercises the policies', () => {
  // A comparison proves little when both sides are empty, or when every user gets the same rows.
  for (const model of MODELS) {
    if (model === 'Locked') continue // no read rule at all: always empty
    test(`${model}: users see different, non-empty sets`, async () => {
      const sets = await Promise.all(Object.values(USERS).map((auth) => zenStackRows(db, model, auth)))
      expect(sets.some((rows) => rows.length > 0)).toBe(true)
      if (model !== 'TeamLead' && model !== 'FolderItem' && model !== 'Folder') {
        expect(new Set(sets.map((rows) => JSON.stringify(rows))).size).toBeGreaterThan(1)
      }
    })
  }
})
