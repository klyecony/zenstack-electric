/**
 * Live behavior against a real Electric: rows must enter and leave a shape
 * when the data the policy depends on changes, including data in other tables.
 *
 * Electric reports rows that leave because a *subquery* changed as `move-out`
 * events, not as deletes. A client has to act on them. TanStack DB's Electric
 * collection does; Electric's own `Shape` class does not (see the last test).
 */
import { Shape, ShapeStream } from '@electric-sql/client'
import { createCollection } from '@tanstack/db'
import { electricCollectionOptions } from '@tanstack/electric-db-collection'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createElectricClient, mergeShapeRows } from '../../src/client/index.js'
import { schema } from '../fixtures/generated/schema.js'
import { APP_URL, createHarness, eventually, type Harness } from './harness.js'

let h: Harness
const abort = new AbortController()
let counter = 0

beforeAll(async () => {
  h = await createHarness()
  // two users with their own project and tasks, independent of the random seed
  await h.db.user.createMany({
    data: [
      { id: 'anna', teamId: 'live', name: 'Anna', email: 'a@x', secret: 's' },
      { id: 'ben', teamId: 'live', name: 'Ben', email: 'b@x', secret: 's' },
    ],
  })
  await h.db.project.create({ data: { id: 'live-p', ownerId: 'anna' } })
  await h.db.task.createMany({
    data: [
      { id: 'live-t1', projectId: 'live-p', title: 'one' },
      { id: 'live-t2', projectId: 'live-p', title: 'two' },
    ],
  })
})

afterAll(async () => {
  abort.abort()
  await h?.close()
})

function clientFor(userId: string) {
  const auth = { id: userId, teamId: 'live', role: 'member' }
  return createElectricClient(schema, { url: APP_URL, fetchClient: h.fetchAs(auth) })
}

/** A TanStack DB collection on a shape, as an app would create it. */
type Model = 'Task' | 'Comment' | 'Folder' | 'Post' | 'Member' | 'Org' | 'Asset' | 'Video'

/**
 * A model as an app reads it with TanStack DB: one collection per part,
 * merged on the id.
 */
async function open(userId: string, model: Model) {
  const parts = clientFor(userId).shapeOptions(model)
  const collections = parts.map((part) =>
    createCollection(
      electricCollectionOptions({
        id: `${part.name}-${userId}-${counter++}`,
        getKey: (row: Record<string, unknown>) => String(row.id),
        shapeOptions: { ...part.options, signal: abort.signal },
      }),
    ),
  )
  await Promise.all(collections.map((c) => c.preload()))
  const rows = () =>
    mergeShapeRows(
      parts,
      // TanStack DB adds its own `$...` properties to rows
      collections.map((c) => c.toArray.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('$'))))),
    ) as Record<string, unknown>[]
  return {
    rows,
    row: (id: string) => rows().find((r) => r.id === id),
    ids: () => rows().map((r) => String(r.id)).sort(),
  }
}

describe('live shapes with TanStack DB', () => {
  test('rows arrive with field names and parsed dates', async () => {
    const anna = await open('anna', 'Task')
    const row = anna.rows().find((r) => r.id === 'live-t1')!
    expect(Object.keys(row).sort()).toEqual(['createdAt', 'id', 'projectId', 'title'])
    expect(row.createdAt).toBeInstanceOf(Date)
    expect(Math.abs((row.createdAt as Date).getTime() - Date.now())).toBeLessThan(5 * 60_000)
  })

  test('each user only sees their own rows', async () => {
    const anna = await open('anna', 'Task')
    const ben = await open('ben', 'Task')
    expect(anna.ids()).toEqual(['live-t1', 'live-t2'])
    expect(ben.ids()).toEqual([])
  })

  test('inserts and deletes arrive live', async () => {
    const anna = await open('anna', 'Task')
    await h.db.task.create({ data: { id: 'live-t3', projectId: 'live-p', title: 'three' } })
    await eventually(() => expect(anna.ids()).toEqual(['live-t1', 'live-t2', 'live-t3']))

    await h.db.task.delete({ where: { id: 'live-t3' } })
    await eventually(() => expect(anna.ids()).toEqual(['live-t1', 'live-t2']))
  })

  test('rows move when the parent row changes owner', async () => {
    const anna = await open('anna', 'Task')
    const ben = await open('ben', 'Task')
    try {
      // the tasks themselves are untouched: only Project.ownerId changes
      await h.db.project.update({ where: { id: 'live-p' }, data: { ownerId: 'ben' } })
      await eventually(() => {
        expect(anna.ids()).toEqual([])
        expect(ben.ids()).toEqual(['live-t1', 'live-t2'])
      })
    } finally {
      await h.db.project.update({ where: { id: 'live-p' }, data: { ownerId: 'anna' } })
    }
    await eventually(() => {
      expect(anna.ids()).toEqual(['live-t1', 'live-t2'])
      expect(ben.ids()).toEqual([])
    })
  })

  test('rows move through two relation levels', async () => {
    // Comment -> Task -> Project.ownerId. The task is titled "x", so only the owner rule can match.
    await h.db.task.create({ data: { id: 'live-tx', projectId: 'live-p', title: 'x' } })
    await h.db.comment.create({ data: { id: 'live-c1', taskId: 'live-tx', body: 'b' } })
    const anna = await open('anna', 'Comment')
    const ben = await open('ben', 'Comment')
    await eventually(() => expect(anna.ids()).toContain('live-c1'))
    expect(ben.ids()).not.toContain('live-c1')

    try {
      await h.db.project.update({ where: { id: 'live-p' }, data: { ownerId: 'ben' } })
      await eventually(() => {
        expect(anna.ids()).not.toContain('live-c1')
        expect(ben.ids()).toContain('live-c1')
      })
    } finally {
      await h.db.project.update({ where: { id: 'live-p' }, data: { ownerId: 'anna' } })
    }
    await eventually(() => expect(anna.ids()).toContain('live-c1'))
  })

  test('deleting the parent removes the children', async () => {
    await h.db.project.create({ data: { id: 'live-p2', ownerId: 'anna' } })
    await h.db.task.create({ data: { id: 'live-t9', projectId: 'live-p2', title: 'nine' } })
    const anna = await open('anna', 'Task')
    await eventually(() => expect(anna.ids()).toContain('live-t9'))

    await h.db.project.delete({ where: { id: 'live-p2' } }) // onDelete: Cascade
    await eventually(() => expect(anna.ids()).not.toContain('live-t9'))
  })
})

describe('live shapes: collection predicates and check()', () => {
  test('some: a row enters when a matching child appears, and leaves with it', async () => {
    // Folder: items?[name == 'x']
    await h.db.folder.create({ data: { id: 'live-f' } })
    const anna = await open('anna', 'Folder')
    expect(anna.ids()).not.toContain('live-f')

    await h.db.folderItem.create({ data: { id: 'live-fi', folderId: 'live-f', name: 'x' } })
    await eventually(() => expect(anna.ids()).toContain('live-f'))

    await h.db.folderItem.update({ where: { id: 'live-fi' }, data: { name: 'y' } })
    await eventually(() => expect(anna.ids()).not.toContain('live-f'))
  })

  test('none, through a many-to-many relation: a row leaves when a forbidden tag is attached', async () => {
    // Post: tags^[name == 'secret'] && authorId == auth().id
    await h.db.tag.create({ data: { id: 'live-secret', name: 'secret' } })
    await h.db.post.create({ data: { id: 'live-post', authorId: 'anna' } })
    const anna = await open('anna', 'Post')
    await eventually(() => expect(anna.ids()).toContain('live-post'))

    await h.db.post.update({ where: { id: 'live-post' }, data: { tags: { connect: [{ id: 'live-secret' }] } } })
    await eventually(() => expect(anna.ids()).not.toContain('live-post'))

    await h.db.post.update({ where: { id: 'live-post' }, data: { tags: { disconnect: [{ id: 'live-secret' }] } } })
    await eventually(() => expect(anna.ids()).toContain('live-post'))
  })

  test('check(): rows follow the policy of the related row', async () => {
    // Member: check(org); Org: members?[userId == auth().id]
    await h.db.org.create({ data: { id: 'live-org', plan: 'free' } })
    await h.db.member.create({ data: { id: 'live-m-ben', orgId: 'live-org', userId: 'ben', role: 'member' } })
    const anna = await open('anna', 'Member')
    const orgs = await open('anna', 'Org')
    expect(anna.ids()).not.toContain('live-m-ben')
    expect(orgs.ids()).not.toContain('live-org')

    // anna joins: the org becomes readable for her, and with it every membership of that org
    await h.db.member.create({ data: { id: 'live-m-anna', orgId: 'live-org', userId: 'anna', role: 'member' } })
    await eventually(() => {
      expect(orgs.ids()).toContain('live-org')
      expect(anna.ids()).toEqual(expect.arrayContaining(['live-m-anna', 'live-m-ben']))
    })

    await h.db.member.delete({ where: { id: 'live-m-anna' } })
    await eventually(() => {
      expect(orgs.ids()).not.toContain('live-org')
      expect(anna.ids()).not.toContain('live-m-ben')
    })
  })
})

describe('live shapes: several parts per model', () => {
  test('a protected field appears and disappears with the right to read it', async () => {
    // Asset.note: @allow('read', auth().id == ownerId); the asset itself is public
    await h.db.video.create({ data: { id: 'live-v-note', ownerId: 'ben', public: true, duration: 50, url: 'ok', note: 'secret note' } })
    const anna = await open('anna', 'Asset')
    await eventually(() => expect(anna.row('live-v-note')).toMatchObject({ public: true, note: null, duration: 50 }))

    await h.db.asset.update({ where: { id: 'live-v-note' }, data: { ownerId: 'anna' } })
    await eventually(() => expect(anna.row('live-v-note')).toMatchObject({ note: 'secret note' }))

    await h.db.asset.update({ where: { id: 'live-v-note' }, data: { ownerId: 'ben' } })
    await eventually(() => expect(anna.row('live-v-note')).toMatchObject({ note: null }))
  })

  test('inherited fields of a sub model fill in when the base row becomes readable', async () => {
    // readable as a Video (short), but not as an Asset: the inherited fields are null
    await h.db.video.create({ data: { id: 'live-v-short', ownerId: 'ben', duration: 5, url: 'ok' } })
    const anna = await open('anna', 'Video')
    await eventually(() => expect(anna.row('live-v-short')).toMatchObject({ duration: 5, public: null, ownerId: null }))

    await h.db.asset.update({ where: { id: 'live-v-short' }, data: { public: true } })
    await eventually(() => expect(anna.row('live-v-short')).toMatchObject({ duration: 5, public: true, ownerId: 'ben' }))
  })

  test('sub model fields of a base row come and go with the sub model policy', async () => {
    // Video: @@deny('read', url == 'bad')
    await h.db.video.create({ data: { id: 'live-v-url', ownerId: 'anna', duration: 50, url: 'ok' } })
    const anna = await open('anna', 'Asset')
    await eventually(() => expect(anna.row('live-v-url')).toMatchObject({ kind: 'Video', duration: 50, url: 'ok' }))

    await h.db.video.update({ where: { id: 'live-v-url' }, data: { url: 'bad' } })
    await eventually(() => {
      const row = anna.row('live-v-url')!
      expect(row.kind).toBe('Video')
      expect(row).not.toHaveProperty('duration')
    })
  })
})

describe("Electric's own Shape class", () => {
  test('receives inserts, but keeps rows that moved out of the shape', async () => {
    await h.db.project.create({ data: { id: 'live-p3', ownerId: 'anna' } })
    await h.db.task.create({ data: { id: 'live-t30', projectId: 'live-p3', title: 't' } })
    const stream = new ShapeStream({ ...clientFor('anna').shapeOptions('Task')[0].options, signal: abort.signal })
    const shape = new Shape(stream)
    const moveOuts: unknown[] = []
    stream.subscribe((messages) => {
      for (const m of messages) if ((m.headers as { event?: string }).event === 'move-out') moveOuts.push(m)
    })
    const ids = () => shape.currentRows.map((r) => String(r.id))
    await shape.rows
    await eventually(() => expect(ids()).toContain('live-t30'))

    await h.db.project.update({ where: { id: 'live-p3' }, data: { ownerId: 'ben' } })
    // Electric tells the client that rows left ...
    await eventually(() => expect(moveOuts.length).toBeGreaterThan(0))
    // ... but `Shape` does not act on it. This documents why the README warns about it.
    expect(ids()).toContain('live-t30')
  })
})
