import { describe, expect, test } from 'vitest'
import { AccessError, columnMap, createReadAccess } from '../src/index.js'
import { schema } from './fixtures/generated/schema.js'
import { schema as unsupported } from './fixtures/generated-unsupported/schema.js'

const access = createReadAccess(schema)
const u1 = { id: 'u1', teamId: 't1', role: 'member' }

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    if (err instanceof AccessError) return err.code
    throw err
  }
  return undefined
}

describe('report', () => {
  test('lists models that cannot be synced, with a reason', () => {
    const timed = access.report.find((r) => r.model === 'Timed')
    expect(timed).toEqual({ model: 'Timed', readable: false, reason: expect.stringContaining('now()') })
    expect(access.report.find((r) => r.model === 'Task')).toEqual({ model: 'Task', readable: true })
    // everything else in the fixture schema is supported
    expect(access.report.filter((r) => !r.readable).map((r) => r.model)).toEqual(['Timed'])
  })
})

describe('what cannot be translated is refused with a reason', () => {
  const report = createReadAccess(unsupported).report
  const reason = (model: string) => {
    const entry = report.find((r) => r.model === model)
    return entry && !entry.readable ? entry.reason : 'READABLE'
  }

  test.each([
    ['Timed', 'now()'],
    ['Box', 'outer row'],
    ['BoxOr', 'outer row'],
    ['BoxAll', 'outer row'],
    ['BoxNested', 'outer row'],
    ['Leaf', 'across relations'],
    ['Phrase', 'must be a literal or come from auth()'],
    ['Secret', 'must be a literal or come from auth()'],
    ['Note', 'must be a literal or come from auth()'],
  ])('%s: %s', (model, text) => {
    expect(reason(model)).toContain(text)
  })

  test('the models around them stay readable', () => {
    for (const model of ['User', 'Item', 'Branch', 'Tree', 'Folder']) expect(reason(model)).toBe('READABLE')
  })
})

describe('auth() fields that shapes are read without (absentAuthFields)', () => {
  const withoutAgent = createReadAccess(unsupported, { absentAuthFields: ['agent'] })
  const person = { id: 'u1', name: 'Anna' }

  test('a rule that only applies with them set drops out, untranslatable or not', () => {
    const readable = (model: string) => withoutAgent.report.find((r) => r.model === model)?.readable
    expect(readable('Secret')).toBe(true)
    expect(readable('Note')).toBe(true)
    // what does not depend on them is still refused
    expect(readable('Phrase')).toBe(false)
  })

  test('leaves no trace in the shape', () => {
    expect(withoutAgent.resolve('Secret', person).where).toBeUndefined()
    expect(withoutAgent.resolve('Note', person).where).toBeUndefined()
  })

  test('refuses an auth() that has one of them set', () => {
    expect(code(() => withoutAgent.resolve('Secret', { ...person, agent: 'claude' }))).toBe('DENIED')
    expect(code(() => withoutAgent.resolve('Folder', { ...person, agent: 'claude' }))).toBe('DENIED')
    expect(withoutAgent.resolve('Folder', { ...person, agent: null }).where).toBeUndefined()
  })
})

describe('tables and columns', () => {
  test('uses @@map and @map names', () => {
    const shape = access.resolve('Task', u1)
    expect(shape.table).toBe('tasks')
    expect(shape.columns).toEqual(['id', 'project_id', 'title', 'created_at'])
  })

  test('quotes mixed-case table names for Electric', () => {
    expect(access.resolve('Project', u1).table).toBe('"Project"')
  })

  test('@omit fields are never selectable', () => {
    expect(code(() => access.resolve('User', u1, { select: ['secret'] }))).toBe('BAD_REQUEST')
  })

  test('a field with a field-level read policy is its own part, filtered by that policy', () => {
    expect(access.parts('User').map((p) => p.name)).toEqual(['User', 'User.phone'])
    // the root part does not carry the protected field
    expect(access.resolve('User', u1).columns).toEqual(['id', 'teamId', 'name', 'email', 'role', 'labels'])
    const phone = access.resolve('User', u1, { part: 'User.phone' })
    expect(phone.columns).toEqual(['id', 'phone'])
    // model policy AND field policy
    expect(phone.where).toBe('("teamId" = $1 OR "id" = $2) AND "id" = $3')
    expect(phone.params).toEqual(['t1', 'u1', 'u1'])
    expect(access.resolve('User', u1, { select: ['name'] }).columns).toEqual(['id', 'name'])
  })

  test('a field policy that only depends on the user folds to all rows or to none', () => {
    // Doc.internal: @allow('read', auth().role == 'admin')
    const policy = access.resolve('Doc', { id: 'a', role: 'admin' }).where
    expect(access.resolve('Doc', { id: 'a', role: 'admin' }, { part: 'Doc.internal' }).where).toBe(policy)
    expect(access.resolve('Doc', u1, { part: 'Doc.internal' }).where).toBe('false')
  })

  test('polymorphic models: one part per table, each with the policy of its own model', () => {
    expect(access.parts('Video').map((p) => p.name)).toEqual(['Video', 'Asset', 'Asset.note'])

    // the sub model's own table: inherited fields are looked up in the base table
    const video = access.resolve('Video', u1)
    expect(video.table).toBe('"Video"')
    expect(video.columns).toEqual(['id', 'duration', 'url'])
    expect(video.where).toContain('"id" IN (SELECT "id" FROM "Asset" WHERE "public" = true)')
    expect(video.where).toContain('"duration" < 10')

    // the base table: the base model's policy, and only rows of this sub model
    const base = access.resolve('Video', u1, { part: 'Asset' })
    expect(base.table).toBe('"Asset"')
    expect(base.columns).toEqual(['id', 'ownerId', 'public', 'kind'])
    expect(base.where).toBe('("public" = true OR "ownerId" = $1) AND "ownerId" <> $2 AND "kind" = $3')
    expect(base.params).toEqual(['u1', 'u6', 'Video'])

    // two levels up: Photo -> Image -> Asset
    expect(access.resolve('Photo', u1, { part: 'Asset' }).params).toContain('Image')
    expect(access.resolve('Photo', u1, { part: 'Image' }).where).toContain('"imageKind" = $')
  })

  test('parts are checked', () => {
    expect(code(() => access.resolve('Task', u1, { part: 'Nope' }))).toBe('BAD_REQUEST')
    expect(code(() => access.resolve('Doc', u1, { part: 'Doc.draft', where: { status: 'x' } }))).toBe('BAD_REQUEST')
    // a part that the select does not ask for does not exist for that request
    expect(code(() => access.resolve('Doc', u1, { part: 'Doc.draft', select: ['status'] }))).toBe('BAD_REQUEST')
  })

  test('id fields are always included', () => {
    expect(access.resolve('Task', u1, { select: ['title'] }).columns).toEqual(['id', 'title'])
  })

  test('relations and unknown fields are rejected', () => {
    expect(code(() => access.resolve('Task', u1, { select: ['project'] }))).toBe('BAD_REQUEST')
    expect(code(() => access.resolve('Task', u1, { select: ['nope'] }))).toBe('BAD_REQUEST')
  })

  test('columnMap maps database columns back to fields', () => {
    expect(columnMap(schema, 'Task')).toEqual({ id: 'id', project_id: 'projectId', title: 'title', created_at: 'createdAt' })
  })
})

describe('row filters', () => {
  test('relation hops become IN subqueries', () => {
    const shape = access.resolve('Task', u1)
    expect(shape.where).toBe('"project_id" IN (SELECT "id" FROM "Project" WHERE "ownerId" = $1)')
    expect(shape.params).toEqual(['u1'])
  })

  test('auth-only conditions fold away', () => {
    expect(access.resolve('Task', { id: 'a', role: 'admin' }).where).toBeUndefined()
  })

  test('@@deny with auth() == null blocks anonymous users entirely', () => {
    expect(code(() => access.resolve('Project', null))).toBe('DENIED')
  })

  test('models without read rules are denied', () => {
    expect(code(() => access.resolve('Locked', u1))).toBe('DENIED')
  })

  test('unknown models', () => {
    expect(code(() => access.resolve('Nope', u1))).toBe('NOT_FOUND')
  })

  test('unsupported policies are refused, not guessed', () => {
    expect(code(() => access.resolve('Timed', u1))).toBe('UNSUPPORTED')
  })

  test('a relation held by the other side', () => {
    expect(access.resolve('Team', u1).where).toBe('"id" IN (SELECT "teamId" FROM "TeamLead" WHERE "userId" = $1)')
    // anonymous: `lead.userId == null` is also true for teams without a lead
    expect(access.resolve('Team', null).where).toBe('NOT ("id" IN (SELECT "teamId" FROM "TeamLead"))')
  })

  test('collection predicates', () => {
    expect(access.resolve('Folder', u1).where).toBe('"id" IN (SELECT "folderId" FROM "FolderItem" WHERE "name" = $1)')
    // none: NOT around the subquery
    expect(access.resolve('Post', { id: 'u1' }).where).toContain(
      'NOT ("id" IN (SELECT "A" FROM "_PostToTag" WHERE "B" IN (SELECT "id" FROM "Tag" WHERE "name" = $2)))',
    )
    // compared with the outer row: an extra column in the IN
    expect(access.resolve('Org', u1).where).toContain('("id", "ownerId") IN (SELECT "orgId", "userId" FROM "Member" WHERE "role" = ')
  })

  test('compound keys are written in the order of the selected columns', () => {
    // Electric 1.8 orders the selected columns by name; "code" sorts before "country"
    expect(access.resolve('Shop', u1).where).toContain('("regionCode", "country") IN (SELECT "code", "country" FROM "Region" WHERE "managerId" = $1)')
  })

  test('collection predicates on auth() are evaluated against the auth object', () => {
    const member = { id: 'u1', memberships: [{ orgId: 'o1', role: 'member' }, { orgId: 'o2', role: 'member' }] }
    const shape = access.resolve('Space', member)
    expect(shape.where).toContain('"orgId" = $1 OR "orgId" = $2')
    expect(shape.params.slice(0, 2)).toEqual(['o1', 'o2'])
  })

  test('functions', () => {
    const where = access.resolve('OrgDoc', { ...u1, name: '50%', labels: ['a'] }).where!
    expect(where).toContain('"title" LIKE $')
    expect(where).toContain('"title" ILIKE $')
    expect(where).toContain('"tags" @> ARRAY[$')
    expect(where).toContain('"tags" && ARRAY[$')
    expect(where).toContain(' = ANY("editors")')
    // wildcards in the search value are escaped
    expect(access.resolve('OrgDoc', { ...u1, name: '50%', labels: ['a'] }).params).toContain('%50\\%%')
  })

  test('client filters are AND-ed and parameterized', () => {
    const shape = access.resolve('Task', u1, { where: { projectId: 'p1' } })
    expect(shape.where).toBe('"project_id" IN (SELECT "id" FROM "Project" WHERE "ownerId" = $1) AND "project_id" = $2')
    expect(shape.params).toEqual(['u1', 'p1'])
  })

  test('client filters are validated', () => {
    expect(code(() => access.resolve('Task', u1, { where: { title: 5 } }))).toBe('BAD_REQUEST')
    expect(code(() => access.resolve('Task', u1, { where: { title: { contains: 'x' } } }))).toBe('BAD_REQUEST')
    expect(code(() => access.resolve('User', u1, { select: ['name'], where: { secret: 's' } }))).toBe('BAD_REQUEST')
    expect(code(() => access.resolve('Task', u1, { where: { project: 'p1' } }))).toBe('BAD_REQUEST')
  })

  test('values never end up in the SQL text', () => {
    const shape = access.resolve('Task', { id: `x' OR 1=1 --`, role: 'member' }, { where: { title: `"; DROP TABLE x` } })
    expect(shape.where).not.toContain('OR 1=1')
    expect(shape.where).not.toContain('DROP')
  })
})
