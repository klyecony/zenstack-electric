import { describe, expect, test, vi } from 'vitest'
import { electricHandler } from '../src/server/index.js'
import { schema } from './fixtures/generated/schema.js'

function setup(auth: unknown = { id: 'u1', teamId: 't1', role: 'member' }) {
  const calls: URL[] = []
  const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
    calls.push(new URL(String(input)))
    return new Response('[]', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'electric-handle': 'h1',
        'electric-offset': '0_0',
        'cache-control': 'public, max-age=60',
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'electric-handle,electric-offset',
        'content-encoding': 'gzip',
      },
    })
  })
  const warn = vi.fn()
  const handler = electricHandler({
    schema,
    getAuth: () => auth,
    electricUrl: 'http://electric:3000',
    electricSecret: 's3cret',
    fetch: fetchMock as unknown as typeof fetch,
    onUnreadableModels: warn,
  })
  return { handler, calls, warn }
}

const get = (query: string) => new Request(`http://app/api/electric?${query}`)

describe('electricHandler', () => {
  test('builds the Electric request from schema and policy', async () => {
    const { handler, calls } = setup()
    const res = await handler(get('model=Task&offset=-1'))
    expect(res.status).toBe(200)
    const url = calls[0]!
    expect(url.origin + url.pathname).toBe('http://electric:3000/v1/shape')
    expect(url.searchParams.get('table')).toBe('tasks')
    expect(url.searchParams.get('columns')).toBe('id,project_id,title,created_at')
    expect(url.searchParams.get('where')).toBe('"project_id" IN (SELECT "id" FROM "Project" WHERE "ownerId" = $1)')
    expect(url.searchParams.get('params[1]')).toBe('u1')
    expect(url.searchParams.get('secret')).toBe('s3cret')
    expect(url.searchParams.get('offset')).toBe('-1')
  })

  test('ignores table, where, columns and subset params from the client', async () => {
    const { handler, calls } = setup()
    await handler(get('model=Task&offset=-1&table=User&where=true&columns=secret&subset__where=1%3D1&params[1]=x'))
    const url = calls[0]!
    expect(url.searchParams.get('table')).toBe('tasks')
    expect(url.searchParams.getAll('where')).toHaveLength(1)
    expect(url.searchParams.get('where')).toContain('"ownerId" = $1')
    expect(url.searchParams.get('params[1]')).toBe('u1')
    expect(url.searchParams.has('subset__where')).toBe(false)
  })

  test('passes select and filter', async () => {
    const { handler, calls } = setup()
    const filter = encodeURIComponent(JSON.stringify({ projectId: 'p7' }))
    await handler(get(`model=Task&offset=-1&select=title&filter=${filter}`))
    const url = calls[0]!
    expect(url.searchParams.get('columns')).toBe('id,title')
    expect(url.searchParams.get('where')).toContain('AND "project_id" = $2')
    expect(url.searchParams.get('params[2]')).toBe('p7')
  })

  test('quotes mixed-case columns', async () => {
    const { handler, calls } = setup()
    await handler(get('model=Project&offset=-1'))
    expect(calls[0]!.searchParams.get('columns')).toBe('id,"ownerId",published')
  })

  test('makes responses private and drops CORS and encoding headers', async () => {
    const { handler } = setup()
    const res = await handler(get('model=Task&offset=-1'))
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toContain('Cookie')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('electric-handle')).toBe('h1')
    expect(res.headers.get('access-control-expose-headers')).toBe('electric-handle,electric-offset')
  })

  test('refuses without asking Electric', async () => {
    const anon = setup(null)
    expect((await anon.handler(get('model=Project'))).status).toBe(403)
    expect((await anon.handler(get('model=Nope'))).status).toBe(404)
    expect((await anon.handler(get('model=Folder'))).status).toBe(403)
    expect((await anon.handler(get('model=Task&select=secret'))).status).toBe(400)
    expect((await anon.handler(get('model=Task&filter=%7B'))).status).toBe(400)
    expect((await anon.handler(get(''))).status).toBe(400)
    expect(anon.calls).toHaveLength(0)
  })

  test('reports unreadable models once at startup', () => {
    const { warn } = setup()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toEqual([expect.objectContaining({ model: 'Folder', readable: false })])
  })
})
