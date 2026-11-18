import { describe, expect, test, vi } from 'vitest'
import { createElectricClient } from '../src/client/index.js'
import { createCollectionOptions } from '../src/tanstack-db/index.js'
import { schema } from './fixtures/generated/schema.js'

type Call = { url: string; headers: Record<string, string>; body: unknown }

/** An API that accepts every write and answers with transaction id 42. */
function setup(respond: () => Response = () => new Response('{}', { headers: { 'electric-txid': '42' } })) {
  const calls: Call[] = []
  const fetchClient = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) })
    return respond()
  })
  const electric = createElectricClient(schema, {
    url: 'http://app/api/electric',
    headers: { authorization: () => 'Bearer t' },
    fetchClient: fetchClient as unknown as typeof fetch,
  })
  return { synced: createCollectionOptions(electric), electric, calls }
}

/** A mutation as TanStack DB hands it to the write handlers. */
function mutation(id: string, change: { type: 'insert' | 'update' | 'delete'; original?: object; modified?: object; changes?: object }) {
  const awaitTxId = vi.fn(async () => true)
  return {
    awaitTxId,
    mutation: { original: {}, modified: {}, changes: {}, key: 'k', collection: { id, utils: { awaitTxId } }, ...change },
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const write = (options: any, ...mutations: object[]) => options.onInsert({ transaction: { mutations } })

describe('collection options', () => {
  test('a plain model is one Electric collection, keyed by its id', () => {
    const { synced, electric } = setup()
    const options = synced('Task')
    expect(options.id).toBe('Task')
    expect(options.getKey({ id: 't1', projectId: 'p', title: 'x', createdAt: new Date() })).toBe('t1')
    expect(options.sync).toBeDefined()
    expect(electric.shapeOptions('Task')[0].options.params).toEqual({ model: 'Task' })
  })

  test('each selection is a collection of its own', () => {
    const { synced } = setup()
    expect(synced('User', { select: { name: true } }).id).toBe('User:{"select":{"name":true}}')
    expect(synced('Task', { where: { projectId: 'p1' } }).id).toBe('Task:{"where":{"projectId":"p1"}}')
  })

  test('compound ids make a compound key', () => {
    const { synced } = setup()
    expect(synced('Region').getKey({ country: 'de', code: 'by', managerId: 'u1' })).toBe('de|by')
  })

  test('a model that needs several shapes is one collection too', () => {
    const { synced } = setup()
    const options = synced('Video')
    expect(options.id).toBe('Video')
    expect(options.sync).toBeDefined()
    expect(options.onInsert).toBeDefined()
  })
})

describe('writing', () => {
  test('one transaction is one call of the sequential transaction, in order', async () => {
    const { synced, calls } = setup()
    const tasks = synced('Task')
    synced('Region')
    const created = mutation('Task', { type: 'insert', modified: { id: 't1', projectId: 'p', title: 'x' } })
    const renamed = mutation('Task', { type: 'update', original: { id: 't2', title: 'a' }, changes: { title: 'b' } })
    const removed = mutation('Region', { type: 'delete', original: { country: 'de', code: 'by', managerId: 'u1' } })

    await write(tasks, created.mutation, renamed.mutation, removed.mutation)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://app/api/model/$transaction/sequential')
    expect(calls[0]!.headers).toEqual({ authorization: 'Bearer t', 'content-type': 'application/json' })
    expect(calls[0]!.body).toEqual([
      { model: 'Task', op: 'create', args: { data: { id: 't1', projectId: 'p', title: 'x' } } },
      { model: 'Task', op: 'update', args: { where: { id: 't2' }, data: { title: 'b' } } },
      { model: 'Region', op: 'delete', args: { where: { country_code: { country: 'de', code: 'by' } } } },
    ])
    // every collection the transaction touched waits for it
    expect(created.awaitTxId).toHaveBeenCalledWith(42)
    expect(removed.awaitTxId).toHaveBeenCalledWith(42)
  })

  test('an update that changes nothing is not sent', async () => {
    const { synced, calls } = setup()
    const { mutation: unchanged, awaitTxId } = mutation('Task', { type: 'update', original: { id: 't1' }, changes: {} })
    await write(synced('Task'), unchanged)
    expect(calls).toHaveLength(0)
    expect(awaitTxId).not.toHaveBeenCalled()
  })

  test('the API URL can be set, relative to the shape route', async () => {
    const { electric, calls } = setup()
    const synced = createCollectionOptions(electric, { modelUrl: '/rpc/' })
    await write(synced('Task'), mutation('Task', { type: 'insert', modified: { id: 't1' } }).mutation)
    expect(calls[0]!.url).toBe('http://app/rpc/$transaction/sequential')
  })

  test('a rejected write fails with the message of the API', async () => {
    const { synced } = setup(() => new Response(JSON.stringify({ error: { message: 'denied by policy' } }), { status: 403 }))
    const { mutation: created, awaitTxId } = mutation('Task', { type: 'insert', modified: { id: 't1' } })
    await expect(write(synced('Task'), created)).rejects.toThrow('denied by policy')
    expect(awaitTxId).not.toHaveBeenCalled()
  })

  test('a response without the transaction id fails with a hint', async () => {
    const { synced } = setup(() => new Response('{}'))
    await expect(write(synced('Task'), mutation('Task', { type: 'insert', modified: { id: 't1' } }).mutation)).rejects.toThrow(/electricTxid/)
  })

  test('a collection from somewhere else cannot be written', async () => {
    const { synced } = setup()
    await expect(write(synced('Task'), mutation('other', { type: 'insert' }).mutation)).rejects.toThrow(/"other"/)
  })

  test('writes go out one after the other', async () => {
    const order: string[] = []
    let release!: () => void
    const first = new Promise<void>((resolve) => (release = resolve))
    const fetchClient = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const id = JSON.parse(String(init?.body))[0].args.data.id as string
      order.push(`start ${id}`)
      if (id === 'a') await first
      order.push(`end ${id}`)
      return new Response('{}', { headers: { 'electric-txid': '1' } })
    }
    const synced = createCollectionOptions(createElectricClient(schema, { url: 'http://app/api/electric', fetchClient: fetchClient as typeof fetch }))
    const tasks = synced('Task')
    const a = write(tasks, mutation('Task', { type: 'insert', modified: { id: 'a' } }).mutation)
    const b = write(tasks, mutation('Task', { type: 'insert', modified: { id: 'b' } }).mutation)
    await Promise.resolve()
    release()
    await Promise.all([a, b])
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b'])
  })
})
