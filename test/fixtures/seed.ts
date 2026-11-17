/** Shared by the PGlite comparison and the tests against a real Electric. */
import type { ClientContract } from '@zenstackhq/orm'
import { PolicyPlugin } from '@zenstackhq/plugin-policy'
import type { ModelDef } from '@zenstackhq/schema'
import { schema } from './generated/schema.js'

export type Db = ClientContract<typeof schema>
export type Auth = Record<string, unknown> | null

/** Every model whose rows are compared. `Timed` is missing on purpose: `now()` cannot be supported. */
export const MODELS = [
  'User',
  'Project',
  'Task',
  'Comment',
  'Doc',
  'Team',
  'TeamLead',
  'Folder',
  'FolderItem',
  'Locked',
  'Note',
  'Org',
  'Member',
  'OrgDoc',
  'Post',
  'Tag',
  'Space',
  'Region',
  'Shop',
  // polymorphic
  'Asset',
  'Video',
  'Image',
  'Photo',
  'Drawing',
  'Review',
  'Frame',
  'Gallery',
] as const

/**
 * The users every model is read as. They differ in exactly the things the
 * fixture policies look at: id, team, role, name, labels and memberships.
 */
export const USERS: Record<string, Auth> = {
  u1: {
    id: 'u1',
    teamId: 't1',
    role: 'member',
    name: 'x',
    labels: ['a', 'note'],
    memberships: [
      { orgId: 'o1', role: 'admin', userId: 'u1', note: 'zz' },
      { orgId: 'o2', role: 'member', userId: 'u1', note: 'o4' },
    ],
  },
  u2: { id: 'u2', teamId: 't2', role: 'member', name: 'Hello', labels: [], memberships: [{ orgId: 'o3', role: 'banned', userId: 'u2' }] },
  admin: {
    id: 'u5',
    teamId: 't1',
    role: 'admin',
    name: 'pub',
    labels: ['open', 'b'],
    memberships: [
      { orgId: 'o1', role: 'owner', userId: 'u5' },
      { orgId: 'o4', role: 'admin', userId: 'u5' },
    ],
  },
  // no team, no name, no collections at all
  noTeam: { id: 'u3' },
  stranger: { id: 'nobody', teamId: 'none', role: 'member', name: '%', labels: ['zzz'], memberships: [] },
  anonymous: null,
}

export function idFields(model: string): readonly string[] {
  return (schema.models as Record<string, ModelDef>)[model]!.idFields
}

/** One string per row, so models with compound ids compare like the others. */
export function rowKey(model: string, row: Record<string, unknown>): string {
  return idFields(model)
    .map((f) => String(row[f]))
    .join('|')
}

/**
 * `$pushSchema` does not create the join table of implicit many-to-many
 * relations (migrations do). This is the table Prisma and ZenStack expect.
 */
export const JOIN_TABLES_SQL = `
  CREATE TABLE "_PostToTag" (
    "A" text NOT NULL REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "B" text NOT NULL REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    PRIMARY KEY ("A", "B")
  );
  CREATE INDEX "_PostToTag_B_index" ON "_PostToTag" ("B");
`

/** small deterministic PRNG so failures are reproducible */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}

export async function seed(db: Db): Promise<void> {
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
        internal: maybe('internal', 0.2),
        draft: maybe('draft', 0.2),
        keywords: pick([[], ['k1'], ['k1', 'k2']]),
      },
    })
  }
  // @@deny('read', archived): NULL does not deny, only TRUE does
  await db.doc.createMany({
    data: [
      { id: 'd-archived-null', ownerId: 'u1', archived: null, status: 'draft', draft: 'mine', keywords: ['k'] },
      { id: 'd-archived-true', ownerId: 'u1', archived: true, status: 'draft' },
      { id: 'd-archived-false', ownerId: 'u1', archived: false, status: 'shared', draft: 'hidden by the deny on the field', internal: 'i' },
    ],
  })
  for (let i = 0; i < 8; i++) {
    await db.team.create({ data: { id: `team${i}`, name: 'n' } })
    if (rand() < 0.6) await db.teamLead.create({ data: { id: `lead${i}`, teamId: `team${i}`, userId: pick(userIds) } })
  }
  for (let i = 0; i < 4; i++) {
    await db.folder.create({ data: { id: `f${i}` } })
    for (let j = 0; j < i; j++) await db.folderItem.create({ data: { id: `fi${i}-${j}`, folderId: `f${i}`, name: pick(['x', 'y']) } })
  }
  await db.locked.create({ data: { id: 'l1' } })
  for (let i = 0; i < 30; i++) {
    await db.note.create({
      data: { id: `n${i}`, ownerId: pick(userIds), teamId: pick(['t1', 't2']), visibility: pick(['PRIVATE', 'TEAM', 'PUBLIC']) },
    })
  }

  // collection predicates, check(), comparisons with the outer row
  const orgIds = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8']
  for (const id of orgIds) {
    await db.org.create({ data: { id, ownerId: maybe(pick(userIds)), plan: pick(['free', 'open', 'strict', 'owned']) } })
  }
  // o7 and o8 stay without members
  for (let i = 0; i < 28; i++) {
    await db.member.create({
      data: { id: `m${i}`, orgId: pick(orgIds.slice(0, 6)), userId: pick(userIds), role: pick(['member', 'admin', 'admin', 'banned', 'hidden']) },
    })
  }
  // one org whose members are all admins, one where the owner is an admin member
  await db.org.create({ data: { id: 'o-admins', ownerId: 'u4', plan: 'strict' } })
  await db.member.create({ data: { id: 'm-a1', orgId: 'o-admins', userId: 'u4', role: 'admin' } })
  await db.org.create({ data: { id: 'o-owned', ownerId: 'u6', plan: 'owned' } })
  await db.member.create({ data: { id: 'm-o1', orgId: 'o-owned', userId: 'u6', role: 'admin' } })

  // "all" on a nullable field: a missing note is not a violation, a different note is
  await db.org.create({ data: { id: 'o-noted', plan: 'noted' } })
  await db.member.createMany({
    data: [
      { id: 'm-n1', orgId: 'o-noted', userId: 'u4', role: 'member', note: 'ok' },
      { id: 'm-n2', orgId: 'o-noted', userId: 'u6', role: 'member', note: null },
    ],
  })
  await db.org.create({ data: { id: 'o-noted-bad', plan: 'noted' } })
  await db.member.create({ data: { id: 'm-n3', orgId: 'o-noted-bad', userId: 'u4', role: 'member', note: 'no' } })
  // an org without owner: comparisons with its ownerId are NULL
  await db.org.create({ data: { id: 'o-noowner', ownerId: null, plan: 'free' } })
  // "the owner is not a member": no owner, an owner who is not a member, an owner who is
  await db.org.createMany({
    data: [
      { id: 'o-lonely-none', ownerId: null, plan: 'lonely' },
      { id: 'o-lonely-out', ownerId: 'u2', plan: 'lonely' },
      { id: 'o-lonely-in', ownerId: 'u4', plan: 'lonely' },
    ],
  })
  await db.member.createMany({
    data: [
      { id: 'm-l1', orgId: 'o-lonely-none', userId: 'u4', role: 'member' },
      { id: 'm-l2', orgId: 'o-lonely-out', userId: 'u4', role: 'member' },
      { id: 'm-l3', orgId: 'o-lonely-in', userId: 'u4', role: 'member' },
    ],
  })

  const allOrgs = [...orgIds, 'o-admins', 'o-owned']
  const plainDoc = { tags: [], editors: [] }
  await db.orgDoc.createMany({
    data: [
      // no org at all: "every member ..." holds
      { id: 'od-noorg', orgId: null, authorId: null, title: 'plain', kind: 'open', ...plainDoc },
      // readable by title; the deny compares authorId with a NULL ownerId, which is NULL and does not block
      { id: 'od-nullowner', orgId: 'o-noowner', authorId: 'u1', title: 'pub', kind: 'private', ...plainDoc },
      // same, but the owner is someone else: blocked
      { id: 'od-otherowner', orgId: 'o-owned', authorId: 'u1', title: 'pub', kind: 'private', ...plainDoc },
      // contains(title, auth().name, true): only matches when case is ignored (u2 is called "Hello")
      { id: 'od-case', orgId: null, authorId: null, title: 'say HELLO', kind: 'named', ...plainDoc },
      // isEmpty(tags) is never TRUE in ZenStack, so this one stays hidden
      { id: 'od-untagged', orgId: null, authorId: null, title: 'plain', kind: 'untagged', ...plainDoc },
      { id: 'od-tagged', orgId: null, authorId: null, title: 'plain', kind: 'tagged', tags: ['zz'], editors: [] },
    ],
  })
  for (let i = 0; i < 80; i++) {
    await db.orgDoc.create({
      data: {
        id: `od${i}`,
        orgId: maybe(pick(allOrgs), 0.2),
        authorId: maybe(pick(userIds), 0.2),
        title: pick(['public note', 'pub', 'draft!', 'x-ray', 'Hello X', 'plain', '100%_done', 'open']),
        kind: pick(['note', 'open', 'private', 'named', 'plan', 'labels', 'tagged', 'untagged', 'a']),
        tags: pick([[], ['public'], ['a'], ['a', 'b'], ['b', 'c'], ['c']]),
        editors: pick([[], ['u1'], ['u2', 'u5']]),
      },
    })
  }

  // implicit many-to-many
  const tagNames = ['public', 'secret', 'mine', 'x', 'mine', 'mine']
  for (let i = 0; i < tagNames.length; i++) await db.tag.create({ data: { id: `tg${i}`, name: tagNames[i]! } })
  for (let i = 0; i < 14; i++) {
    // tg5 never gets a post; tg4 only posts of u1
    const tags = [0, 1, 2, 3].filter(() => rand() < 0.35).map((n) => ({ id: `tg${n}` }))
    await db.post.create({ data: { id: `po${i}`, authorId: pick(userIds), tags: { connect: tags } } })
  }
  await db.post.create({ data: { id: 'po-u1', authorId: 'u1', tags: { connect: [{ id: 'tg4' }] } } })

  // collection predicates on auth()
  for (let i = 0; i < 24; i++) {
    await db.space.create({ data: { id: `s${i}`, orgId: pick(['o1', 'o2', 'o3', 'o4', 'zz']), level: Math.floor(rand() * 9) } })
  }
  // one space per org for the levels that single rules look at
  for (const level of [6, 7, 8]) {
    for (const orgId of ['o1', 'o4', 'zz']) await db.space.create({ data: { id: `s-${level}-${orgId}`, orgId, level } })
  }

  // compound keys
  const regions = [
    ['de', 'n'],
    ['de', 's'],
    ['fr', 'n'],
    ['fr', 's'],
  ] as const
  for (const [country, code] of regions) await db.region.create({ data: { country, code, managerId: pick(userIds) } })
  for (let i = 0; i < 16; i++) {
    const roll = rand()
    const region = pick(regions.slice(0, 3))
    await db.shop.create({
      data: {
        id: `sh${i}`,
        // a full key, a half key (no region), or none
        country: roll < 0.8 ? region[0] : null,
        regionCode: roll < 0.6 ? region[1] : null,
        name: pick(['open', 'closed', 'free', 'x']),
      },
    })
  }

  await seedPolymorphic(db, rand)
}

/** Asset -> Video, Asset -> Image -> Photo / Drawing, and the models that point at them. */
async function seedPolymorphic(db: Db, rand: () => number): Promise<void> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  for (const id of ['g-pub', 'g-private', 'g-empty', 'g-wide']) await db.gallery.create({ data: { id } })

  // Each row is here for a reason; the names say which rule they are about.
  const videos = [
    { id: 'v-own', ownerId: 'u1', duration: 50, url: 'ok', note: 'mine' },
    { id: 'v-pub', ownerId: 'u2', public: true, duration: 50, url: 'ok', note: 'not yours' },
    // readable only as a Video: the base row is not, so the inherited fields are null
    { id: 'v-short', ownerId: 'u2', duration: 5, url: 'ok' },
    { id: 'v-short-bad', ownerId: 'u2', duration: 5, url: 'bad' },
    // readable only as an Asset: the Video rule denies it, so the video fields are missing
    { id: 'v-pub-bad', ownerId: 'u2', public: true, duration: 50, url: 'bad' },
    // the base model's deny also applies to the sub model
    { id: 'v-u6-short', ownerId: 'u6', duration: 5, url: 'ok' },
    { id: 'v-u6-pub', ownerId: 'u6', public: true, duration: 50, url: 'ok' },
    { id: 'v-none', ownerId: 'u2', duration: 50, url: 'ok' },
    { id: 'v-admin', ownerId: 'u5', duration: 500, url: 'ok', note: 'admin' },
  ]
  for (const data of videos) await db.video.create({ data })

  const photos = [
    { id: 'ph-own', ownerId: 'u1', width: 10, camera: 'x', secret: 's1', format: 'jpg', note: 'mine', galleryId: 'g-private' },
    { id: 'ph-pub', ownerId: 'u2', public: true, width: 20, camera: 'x', secret: 's2', galleryId: 'g-pub' },
    // readable only as a Photo
    { id: 'ph-open', ownerId: 'u2', width: 3, camera: 'open', secret: 's3' },
    // the Image rule denies wide images: Image and Photo fields are missing, the Asset stays
    { id: 'ph-own-wide', ownerId: 'u1', width: 200, camera: 'x', secret: 's4' },
    { id: 'ph-pub-wide', ownerId: 'u2', public: true, width: 200, camera: 'open', galleryId: 'g-wide' },
    { id: 'ph-admin', ownerId: 'u5', width: 4, camera: 'x', secret: 's5', format: 'raw' },
  ]
  for (const data of photos) await db.photo.create({ data })

  const drawings = [
    { id: 'dr-own', ownerId: 'u1', tool: 'pen', width: 4, secret: 's6' },
    { id: 'dr-pub', ownerId: 'u5', public: true, tool: 'ink', width: 7, galleryId: 'g-pub' },
    { id: 'dr-none', ownerId: 'u2', tool: 'pen', width: 2, galleryId: 'g-private' },
  ]
  for (const data of drawings) await db.drawing.create({ data })

  const owners = ['u1', 'u2', 'u4', 'u5', 'u6']
  for (let i = 0; i < 12; i++) {
    await db.video.create({
      data: { id: `v${i}`, ownerId: pick(owners), public: rand() < 0.4, duration: pick([5, 50]), url: pick(['ok', 'ok', 'bad']) },
    })
    await db.photo.create({
      data: { id: `ph${i}`, ownerId: pick(owners), public: rand() < 0.4, width: pick([1, 6, 150]), camera: pick(['open', 'x']), secret: 's' },
    })
  }

  const assetIds = [...videos, ...photos, ...drawings].map((a) => a.id)
  for (const [i, assetId] of assetIds.entries()) {
    await db.review.create({ data: { id: `r${i}`, assetId, stars: (i % 3) + 1 } })
  }
  for (const [i, video] of videos.entries()) await db.frame.create({ data: { id: `fr${i}`, videoId: video.id } })
}

function delegateOf(db: Db, auth: Auth, model: string) {
  const policyDb = db.$use(new PolicyPlugin())
  const client = auth ? policyDb.$setAuth(auth as never) : policyDb.$setAuth(undefined)
  return (client as unknown as Record<string, { findMany: (args: unknown) => Promise<Record<string, unknown>[]> }>)[
    model[0]!.toLowerCase() + model.slice(1)
  ]!
}

/** Keys of the rows ZenStack itself returns for this user. */
export async function zenStackKeys(db: Db, model: string, auth: Auth, where?: Record<string, unknown>): Promise<string[]> {
  const select = Object.fromEntries(idFields(model).map((f) => [f, true]))
  const rows = await delegateOf(db, auth, model).findMany({ ...(where ? { where } : {}), select })
  return rows.map((r) => rowKey(model, r)).sort()
}

/**
 * The rows ZenStack itself returns for this user, with all their fields:
 * the reference everything is compared with.
 */
export async function zenStackRows(db: Db, model: string, auth: Auth, where?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const rows = await delegateOf(db, auth, model).findMany(where ? { where } : {})
  return comparable(model, rows)
}

/** Rows in a form two sources can be compared in: sorted, dates as ISO strings, undefined fields dropped. */
export function comparable(model: string, rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rows
    .map((row) => {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(row).sort()) {
        const value = row[key]
        if (value === undefined) continue
        out[key] = value instanceof Date ? value.toISOString() : value
      }
      return out
    })
    .sort((a, b) => rowKey(model, a).localeCompare(rowKey(model, b)))
}

/** Client filters used in both test suites. */
export const FILTER_CASES: [model: string, where: Record<string, unknown>][] = [
  ['Task', { projectId: 'p1' }],
  ['Task', { title: { in: ['x', 'z'] } }],
  ['Doc', { ownerId: null }],
  ['Doc', { status: 'public', archived: false }],
  ['Project', { published: true }],
  ['Note', { visibility: 'TEAM' }],
  ['Note', { visibility: { in: ['TEAM', 'PRIVATE'] } }],
  ['OrgDoc', { kind: 'open' }],
  ['Shop', { country: 'de' }],
]
