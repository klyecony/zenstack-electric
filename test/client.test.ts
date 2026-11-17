import { describe, expect, test } from 'vitest'
import { createElectricClient, mergeShapeRows } from '../src/client/index.js'
import { schema } from './fixtures/generated/schema.js'

const electric = createElectricClient(schema, { url: 'http://app/api/electric' })

describe('shapeOptions', () => {
  test('a plain model is one shape, and sends only model, select and filter', () => {
    const parts = electric.shapeOptions('Task', { select: { title: true }, where: { projectId: 'p1' } })
    expect(parts).toHaveLength(1)
    const [task] = parts
    expect(task.options.url).toBe('http://app/api/electric')
    expect(task.options.params).toEqual({ model: 'Task', select: 'title', filter: '{"projectId":"p1"}' })
    expect(task).toMatchObject({ name: 'Task', kind: 'root', key: ['id'], fields: ['title'] })
  })

  test('maps @map columns to field names and back', () => {
    const [{ options }] = electric.shapeOptions('Task')
    expect(options.columnMapper.decode('created_at')).toBe('createdAt')
    expect(options.columnMapper.decode('project_id')).toBe('projectId')
    expect(options.columnMapper.encode('projectId')).toBe('project_id')
    expect(options.columnMapper.decode('title')).toBe('title')
  })

  test('parses timestamps as UTC dates', () => {
    const [{ options }] = electric.shapeOptions('Task')
    expect(options.parser.timestamp!('2026-11-17 09:12:00.123').toISOString()).toBe('2026-11-17T09:12:00.123Z')
    expect(options.parser.timestamptz!('2026-11-17 10:12:00+01').toISOString()).toBe('2026-11-17T09:12:00.000Z')
    expect(options.parser.date!('2026-11-17').toISOString()).toBe('2026-11-17T00:00:00.000Z')
  })

  test('list fields that are NULL in the database become empty lists', () => {
    const [{ options }] = electric.shapeOptions('OrgDoc')
    expect(options.transformer({ id: 'd', tags: null, editors: ['u1'], title: null })).toEqual({ id: 'd', tags: [], editors: ['u1'], title: null })
  })

  test('relative URLs need a page to resolve against', () => {
    expect(() => createElectricClient(schema)).toThrow(/relative/)
  })
})

describe('models that need several shapes', () => {
  test('a field with a field-level policy gets its own shape', () => {
    const parts = electric.shapeOptions('Doc')
    expect(parts.map((p) => [p.name, p.kind, p.fields])).toEqual([
      ['Doc', 'root', ['ownerId', 'archived', 'status']],
      ['Doc.internal', 'field', ['internal']],
      ['Doc.draft', 'field', ['draft']],
      ['Doc.keywords', 'field', ['keywords']],
    ])
    expect(parts[0].options.params).toEqual({ model: 'Doc' })
    expect(parts[1]!.options.params).toEqual({ model: 'Doc', part: 'Doc.internal' })
  })

  test('a sub model reads its base tables too', () => {
    const parts = electric.shapeOptions('Photo')
    expect(parts.map((p) => [p.name, p.kind])).toEqual([
      ['Photo', 'root'],
      ['Image', 'base'],
      ['Image.secret', 'field'],
      ['Image.format', 'field'],
      ['Asset', 'base'],
      ['Asset.note', 'field'],
    ])
    // columns are mapped per table
    expect(parts[1]!.fields).toEqual(['width', 'imageKind', 'galleryId'])
  })

  test('a base model reads its sub models too', () => {
    const parts = electric.shapeOptions('Asset')
    expect(parts.map((p) => [p.name, p.kind, p.requires])).toEqual([
      ['Asset', 'root', undefined],
      ['Asset.note', 'field', undefined],
      ['Video', 'sub', undefined],
      ['Image', 'sub', undefined],
      ['Image.secret', 'field', 'Image'],
      ['Image.format', 'field', 'Image'],
      // a Photo only counts on rows that are readable as an Image
      ['Photo', 'sub', 'Image'],
      ['Drawing', 'sub', 'Image'],
    ])
  })

  test('select keeps only the parts that deliver something', () => {
    expect(electric.shapeOptions('Doc', { select: { status: true } }).map((p) => p.name)).toEqual(['Doc'])
    expect(electric.shapeOptions('Doc', { select: { draft: true } }).map((p) => p.name)).toEqual(['Doc', 'Doc.draft'])
    // a part that another one depends on stays, even when none of its own fields is selected
    expect(electric.shapeOptions('Asset', { select: { camera: true } }).map((p) => p.name)).toEqual(['Asset', 'Image', 'Photo'])
    expect(() => electric.shapeOptions('User', { select: { secret: true } as never })).toThrow(/@omit/)
  })

  test('the filter only goes to the root part', () => {
    const parts = electric.shapeOptions('Doc', { where: { status: 'public' } })
    expect(parts[0].options.params.filter).toBe('{"status":"public"}')
    expect(parts[1]!.options.params.filter).toBeUndefined()
  })
})

describe('mergeShapeRows', () => {
  test('protected fields are null where their part has no row', () => {
    const parts = electric.shapeOptions('Doc', { select: { status: true, draft: true, keywords: true } })
    const rows = mergeShapeRows(parts, [
      [
        { id: 'd1', status: 'public' },
        { id: 'd2', status: 'draft' },
      ],
      [{ id: 'd1', draft: 'text' }],
      [{ id: 'd2', keywords: ['k'] }],
    ])
    expect(rows).toEqual([
      { id: 'd1', status: 'public', draft: 'text', keywords: [] },
      { id: 'd2', status: 'draft', draft: null, keywords: ['k'] },
    ])
  })

  test('rows only exist where the root part has them', () => {
    const parts = electric.shapeOptions('Doc', { select: { draft: true } })
    expect(mergeShapeRows(parts, [[], [{ id: 'd9', draft: 'x' }]])).toEqual([])
  })

  test('inherited fields are null, and sub model fields are left out, where they are not readable', () => {
    const parts = electric.shapeOptions('Asset', { select: { public: true, duration: true, width: true, camera: true } })
    expect(parts.map((p) => p.name)).toEqual(['Asset', 'Video', 'Image', 'Photo'])
    const rows = mergeShapeRows(parts, [
      [
        { id: 'video', public: true },
        { id: 'photo', public: true },
        { id: 'hidden-image', public: true },
      ],
      [{ id: 'video', duration: 5 }],
      [{ id: 'photo', width: 3 }],
      // a Photo row whose Image row is not readable does not count
      [
        { id: 'photo', camera: 'x' },
        { id: 'hidden-image', camera: 'y' },
      ],
    ])
    expect(rows).toEqual([
      { id: 'video', public: true, duration: 5 },
      { id: 'photo', public: true, width: 3, camera: 'x' },
      { id: 'hidden-image', public: true },
    ])

    const video = electric.shapeOptions('Video', { select: { duration: true, public: true } })
    expect(mergeShapeRows(video, [[{ id: 'v', duration: 5 }], []])).toEqual([{ id: 'v', duration: 5, public: null }])
  })
})
