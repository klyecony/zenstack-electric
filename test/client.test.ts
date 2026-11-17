import { describe, expect, test } from 'vitest'
import { createElectricClient } from '../src/client/index.js'
import { schema } from './fixtures/generated/schema.js'

const electric = createElectricClient(schema, { url: 'http://app/api/electric' })

describe('shapeOptions', () => {
  test('sends only model, select and filter', () => {
    const opts = electric.shapeOptions('Task', { select: { title: true }, where: { projectId: 'p1' } })
    expect(opts.url).toBe('http://app/api/electric')
    expect(opts.params).toEqual({ model: 'Task', select: 'title', filter: '{"projectId":"p1"}' })
  })

  test('maps @map columns to field names and back', () => {
    const { columnMapper } = electric.shapeOptions('Task')
    expect(columnMapper.decode('created_at')).toBe('createdAt')
    expect(columnMapper.decode('project_id')).toBe('projectId')
    expect(columnMapper.encode('projectId')).toBe('project_id')
    expect(columnMapper.decode('title')).toBe('title')
  })

  test('parses timestamps as UTC dates', () => {
    const { parser } = electric.shapeOptions('Task')
    expect(parser.timestamp!('2026-11-17 09:12:00.123').toISOString()).toBe('2026-11-17T09:12:00.123Z')
    expect(parser.timestamptz!('2026-11-17 10:12:00+01').toISOString()).toBe('2026-11-17T09:12:00.000Z')
    expect(parser.date!('2026-11-17').toISOString()).toBe('2026-11-17T00:00:00.000Z')
  })

  test('relative URLs need a page to resolve against', () => {
    expect(() => createElectricClient(schema)).toThrow(/relative/)
  })
})
