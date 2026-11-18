/**
 * The TanStack DB adapter against a real Electric and Postgres: collections
 * read through the shape route and write through ZenStack, as an app does.
 */
import { createCollection } from '@tanstack/db'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createElectricClient } from '../../src/client/index.js'
import { electricTxid, TXID_HEADER } from '../../src/plugin/index.js'
import { createCollectionOptions, type SyncedCollectionOptions } from '../../src/tanstack-db/index.js'
import { schema } from '../fixtures/generated/schema.js'
import { comparable } from '../fixtures/seed.js'
import { APP_URL, createHarness, eventually, readModel, type Harness } from './harness.js'

let h: Harness
const opened: { cleanup(): Promise<void> }[] = []

const authOf = (userId: string) => ({ id: userId, teamId: 'sync', role: 'member' })

/**
 * `createCollectionOptions` for one user. Shape requests go to the handler;
 * writes are run the way ZenStack's RPC API runs a sequential transaction:
 * under the user's policies, with `electricTxid` reporting the transaction.
 */
function syncedFor(userId: string) {
  const auth = authOf(userId)
  const shapes = h.fetchAs(auth)
  const db = h.db.$use(new PolicyPlugin()).$setAuth(auth)
  const fetchClient: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (!url.pathname.startsWith('/api/model/')) return shapes(input, init)
    const operations = JSON.parse(String(init?.body)) as { model: string; op: string; args: object }[]
    let txid: number | undefined
    try {
      await db.$use(electricTxid((id) => (txid = id))).$transaction(async (tx) => {
        for (const { model, op, args } of operations) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (tx as any)[model[0]!.toLowerCase() + model.slice(1)][op](args)
        }
      })
    } catch (error) {
      return Response.json({ error: { message: (error as Error).message } }, { status: 403 })
    }
    return new Response('{}', { headers: { [TXID_HEADER]: String(txid) } })
  }
  return createCollectionOptions(createElectricClient(schema, { url: APP_URL, fetchClient }))
}

/** A collection as an app creates it, loaded. */
async function open<T extends object>(options: SyncedCollectionOptions<T>) {
  const collection = createCollection(options)
  opened.push(collection)
  await collection.preload()
  return collection
}

/** The rows of a collection without what TanStack DB adds to them. */
const plain = (row: object | undefined) => row && Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith('$')))

beforeAll(async () => {
  h = await createHarness()
  await h.db.user.createMany({
    data: [
      { id: 'cora', teamId: 'sync', name: 'Cora', email: 'c@x', secret: 's' },
      { id: 'dan', teamId: 'sync', name: 'Dan', email: 'd@x', secret: 's' },
    ],
  })
  await h.db.project.create({ data: { id: 'sync-p', ownerId: 'cora' } })
})

afterAll(async () => {
  await Promise.all(opened.map((c) => c.cleanup()))
  await h?.close()
})

describe('a plain model', () => {
  test('inserts, updates and deletes are saved, and synced when the write is done', async () => {
    const tasks = await open(syncedFor('cora')('Task'))

    await tasks.insert({ id: 'sync-t1', projectId: 'sync-p', title: 'one', createdAt: new Date() }).when('settled')
    // no gap: the synced row is there when the optimistic one goes
    expect(tasks.get('sync-t1')).toMatchObject({ title: 'one' })
    expect(await h.db.task.findUnique({ where: { id: 'sync-t1' } })).toMatchObject({ title: 'one' })

    await tasks.update('sync-t1', (task) => void (task.title = 'two')).when('settled')
    expect(tasks.get('sync-t1')).toMatchObject({ title: 'two' })
    expect(await h.db.task.findUnique({ where: { id: 'sync-t1' } })).toMatchObject({ title: 'two' })

    await tasks.delete('sync-t1').when('settled')
    expect(tasks.has('sync-t1')).toBe(false)
    expect(await h.db.task.findUnique({ where: { id: 'sync-t1' } })).toBeNull()
  })

  test('a write the policies reject is rolled back', async () => {
    const tasks = await open(syncedFor('dan')('Task'))
    // the project is Cora's
    const tx = tasks.insert({ id: 'sync-t-denied', projectId: 'sync-p', title: 'no', createdAt: new Date() })
    expect(tasks.has('sync-t-denied')).toBe(true)
    await expect(tx.when('settled')).rejects.toThrow()
    expect(tasks.has('sync-t-denied')).toBe(false)
    expect(await h.db.task.findUnique({ where: { id: 'sync-t-denied' } })).toBeNull()
  })

  test('one transaction over two collections is one write', async () => {
    const synced = syncedFor('cora')
    const tasks = await open(synced('Task'))
    const projects = await open(synced('Project'))
    const { createTransaction } = await import('@tanstack/db')
    const tx = createTransaction({
      autoCommit: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mutationFn: (params) => (tasks.config.onInsert as any)(params),
    })
    tx.mutate(() => {
      projects.insert({ id: 'sync-p2', ownerId: 'cora', published: false })
      tasks.insert({ id: 'sync-t2', projectId: 'sync-p2', title: 'both', createdAt: new Date() })
    })
    await tx.commit()
    expect(projects.get('sync-p2')).toMatchObject({ ownerId: 'cora' })
    expect(tasks.get('sync-t2')).toMatchObject({ projectId: 'sync-p2' })
  })
})

describe('a model that is read as several shapes', () => {
  test('rows are the parts joined, as ZenStack reads them', async () => {
    await h.db.video.create({ data: { id: 'sync-v0', ownerId: 'cora', public: true, duration: 50, url: 'ok', note: 'mine' } })
    await h.db.photo.create({ data: { id: 'sync-ph0', ownerId: 'cora', width: 10, camera: 'open', secret: 'x' } })

    const videos = await open(syncedFor('cora')('Video'))
    await eventually(() =>
      expect(plain(videos.get('sync-v0'))).toEqual({ id: 'sync-v0', ownerId: 'cora', public: true, kind: 'Video', note: 'mine', duration: 50, url: 'ok' }),
    )

    // a base model with sub models and protected fields, for a user who sees less
    for (const user of ['cora', 'dan']) {
      const assets = await open(syncedFor(user)('Asset'))
      const expected = comparable('Asset', await readModel(h, authOf(user), 'Asset'))
      await eventually(() => expect(comparable('Asset', assets.toArray.map((row) => plain(row)!))).toEqual(expected))
    }
  })

  test('changes of any part arrive live', async () => {
    const videos = await open(syncedFor('dan')('Video'))
    // public, but not Dan's: the note is protected
    await h.db.video.create({ data: { id: 'sync-v-live', ownerId: 'cora', public: true, duration: 50, url: 'ok', note: 'n' } })
    await eventually(() => expect(videos.get('sync-v-live')).toMatchObject({ duration: 50, public: true, note: null }))

    await h.db.video.update({ where: { id: 'sync-v-live' }, data: { duration: 60 } })
    await eventually(() => expect(videos.get('sync-v-live')).toMatchObject({ duration: 60 }))

    await h.db.asset.update({ where: { id: 'sync-v-live' }, data: { ownerId: 'dan' } })
    await eventually(() => expect(videos.get('sync-v-live')).toMatchObject({ ownerId: 'dan', note: 'n' }))

    await h.db.video.delete({ where: { id: 'sync-v-live' } })
    await eventually(() => expect(videos.has('sync-v-live')).toBe(false))
  })

  test('rows that were there from the start leave live too', async () => {
    await h.db.video.create({ data: { id: 'sync-v-old', ownerId: 'cora', duration: 50, url: 'ok', note: 'n' } })
    const videos = await open(syncedFor('cora')('Video'))
    await eventually(() => expect(videos.get('sync-v-old')).toMatchObject({ note: 'n' }))

    await h.db.asset.update({ where: { id: 'sync-v-old' }, data: { note: null } })
    await eventually(() => expect(videos.get('sync-v-old')).toMatchObject({ note: null }))

    await h.db.video.delete({ where: { id: 'sync-v-old' } })
    await eventually(() => expect(videos.has('sync-v-old')).toBe(false))
  })

  test('inserts, updates and deletes are saved, with every part synced when the write is done', async () => {
    const videos = await open(syncedFor('cora')('Video'))
    const video = { id: 'sync-v1', ownerId: 'cora', public: false, kind: 'Video', note: 'n', duration: 50, url: 'ok' }

    await videos.insert(video).when('settled')
    // fields of the own table, the base table and the protected field
    expect(plain(videos.get('sync-v1'))).toEqual(video)
    expect(await h.db.video.findUnique({ where: { id: 'sync-v1' } })).toMatchObject(video)

    // a field of the base table
    await videos.update('sync-v1', (row) => void (row.public = true)).when('settled')
    expect(videos.get('sync-v1')).toMatchObject({ public: true })
    // a field of the own table
    await videos.update('sync-v1', (row) => void (row.duration = 70)).when('settled')
    expect(videos.get('sync-v1')).toMatchObject({ duration: 70 })
    // a protected field, and all three at once
    await videos.update('sync-v1', (row) => void Object.assign(row, { note: 'm', url: 'ok2', public: false })).when('settled')
    expect(plain(videos.get('sync-v1'))).toEqual({ ...video, duration: 70, note: 'm', url: 'ok2' })
    expect(await h.db.video.findUnique({ where: { id: 'sync-v1' } })).toMatchObject({ duration: 70, note: 'm', url: 'ok2', public: false })

    await videos.delete('sync-v1').when('settled')
    expect(videos.has('sync-v1')).toBe(false)
    expect(await h.db.asset.findUnique({ where: { id: 'sync-v1' } })).toBeNull()
  })
})
