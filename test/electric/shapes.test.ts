/**
 * Against a real Electric: the rows a shape delivers must be exactly the rows
 * ZenStack returns for the same user. This is the PGlite comparison again, but
 * through `electricHandler` and Electric's own `where` evaluation.
 *
 *   npm run electric:up && npm run test:electric
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { defaultSelect, FILTER_CASES, MODELS, rowKey, USERS, zenStackKeys, type Auth } from '../fixtures/seed.js'
import { createHarness, type Harness } from './harness.js'

let h: Harness

beforeAll(async () => {
  h = await createHarness()
})

afterAll(async () => {
  await h?.close()
})

async function shapeKeys(model: string, auth: Auth, where?: Record<string, unknown>): Promise<string[]> {
  const select = defaultSelect(model)
  const result = await h.read(auth, {
    model,
    ...(select ? { select: select.join(',') } : {}),
    ...(where ? { filter: JSON.stringify(where) } : {}),
  })
  if (result.code === 'DENIED') return []
  expect(result.code).toBeUndefined()
  expect(result.status).toBe(200)
  return result.rows.map((r) => rowKey(model, r)).sort()
}

describe('shapes deliver the same rows as ZenStack', () => {
  for (const model of MODELS) {
    for (const [name, auth] of Object.entries(USERS)) {
      test(`${model} as ${name}`, async () => {
        expect(await shapeKeys(model, auth)).toEqual(await zenStackKeys(h.db, model, auth))
      })
    }
  }
})

describe('client filters', () => {
  for (const [model, where] of FILTER_CASES) {
    for (const user of ['u1', 'admin', 'anonymous'] as const) {
      test(`${model} ${JSON.stringify(where)} as ${user}`, async () => {
        expect(await shapeKeys(model, USERS[user]!, where)).toEqual(await zenStackKeys(h.db, model, USERS[user]!, where))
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
})
