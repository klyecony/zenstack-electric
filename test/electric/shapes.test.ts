/**
 * Against a real Electric: what the shapes of a model deliver must be exactly
 * what ZenStack returns for the same user, row by row and field by field.
 * This is the PGlite comparison again, but through `electricHandler`,
 * Electric's own `where` evaluation and the real Electric client.
 *
 *   npm run electric:up && npm run test:electric
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { comparable, FILTER_CASES, MODELS, USERS, zenStackRows } from '../fixtures/seed.js'
import { createHarness, readModel, type Harness } from './harness.js'

let h: Harness

beforeAll(async () => {
  h = await createHarness()
})

afterAll(async () => {
  await h?.close()
})

describe('shapes deliver the same rows as ZenStack', () => {
  for (const model of MODELS) {
    for (const [name, auth] of Object.entries(USERS)) {
      test(`${model} as ${name}`, async () => {
        expect(comparable(model, await readModel(h, auth, model))).toEqual(await zenStackRows(h.db, model, auth))
      })
    }
  }
})

describe('client filters', () => {
  for (const [model, where] of FILTER_CASES) {
    for (const user of ['u1', 'admin', 'anonymous'] as const) {
      test(`${model} ${JSON.stringify(where)} as ${user}`, async () => {
        const rows = await readModel(h, USERS[user]!, model, { where })
        expect(comparable(model, rows)).toEqual(await zenStackRows(h.db, model, USERS[user]!, where))
      })
    }
  }
})

describe('columns', () => {
  test('only selected columns arrive, under their database names', async () => {
    const result = await h.read(USERS.admin!, { model: 'Task', select: 'title,createdAt' })
    expect(result.rows.length).toBeGreaterThan(0)
    expect(Object.keys(result.rows[0]!).sort()).toEqual(['created_at', 'id', 'title'])
  })

  test('@omit columns never arrive', async () => {
    const result = await h.read(USERS.u1!, { model: 'User', select: 'name,email' })
    expect(result.rows.length).toBeGreaterThan(0)
    for (const row of result.rows) expect(Object.keys(row).sort()).toEqual(['email', 'id', 'name'])
  })

  test('compound primary keys are always part of the shape', async () => {
    const result = await h.read(USERS.admin!, { model: 'Region', select: 'managerId' })
    expect(result.rows.length).toBeGreaterThan(0)
    expect(Object.keys(result.rows[0]!).sort()).toEqual(['code', 'country', 'managerId'])
  })

  test('a part of a model is its own shape, on its own table', async () => {
    // the base table of a sub model: only rows of that sub model, filtered by the base model's policy
    const base = await h.read(USERS.u1!, { model: 'Video', part: 'Asset' })
    expect(base.status).toBe(200)
    expect(base.rows.length).toBeGreaterThan(0)
    expect(new Set(base.rows.map((r) => r.kind))).toEqual(new Set(['Video']))

    // a protected field: only the id and that field
    const secret = await h.read(USERS.u1!, { model: 'Image', part: 'Image.secret' })
    expect(secret.rows.length).toBeGreaterThan(0)
    for (const row of secret.rows) expect(Object.keys(row).sort()).toEqual(['id', 'secret'])
  })

  test('a joined part the user may not read is an empty shape, not an error', async () => {
    // Doc.internal is for admins only
    const result = await h.read(USERS.u1!, { model: 'Doc', part: 'Doc.internal' })
    expect(result).toMatchObject({ status: 200, rows: [] })
  })
})
