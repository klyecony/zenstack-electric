import type { FieldDef, SchemaDef } from '@zenstackhq/schema'
import { buildWhere } from './bind.js'
import { PolicyCompiler } from './compile.js'
import { and, not, type Bound, type SqlValue } from './emit.js'
import { AccessError, UnsupportedPolicyError } from './errors.js'
import type { CompiledPolicy } from './ir.js'
import { columnInfo, columnOf, electricTableName, hasFieldReadPolicy, isColumnField, modelBlocker, tableOf } from './schema-info.js'

/** Simple filter on the model's own columns: equality, `null`, or `{ in: [...] }`, all AND-ed. */
export type ShapeWhere = Record<string, unknown>

export type ShapeRequest = {
  /** Fields to sync. Defaults to all readable fields. Id fields are always added. */
  select?: readonly string[]
  /** Narrows the shape further. Always AND-ed with the policy. */
  where?: ShapeWhere
}

export type ResolvedShape = {
  /** Electric `table` parameter, e.g. `"Project"` or `tasks` */
  table: string
  /** database column names, id columns included */
  columns: string[]
  /** Electric `where`; undefined means all rows */
  where?: string
  /** values for `$1`, `$2`, ... in `where` */
  params: string[]
}

export type ModelReport = { model: string; readable: true } | { model: string; readable: false; reason: string }

type ModelInfo = {
  name: string
  policy?: CompiledPolicy
  blocked?: string
  /** field -> column for every plain column field */
  columns: Record<string, string>
  /** fields that may be synced */
  readable: Set<string>
  idFields: string[]
  fields: Record<string, FieldDef>
  fieldPolicyFields: string[]
  omitted: string[]
}

export type ReadAccess = {
  /** One entry per model: can it be synced, and if not, why. */
  readonly report: ModelReport[]
  /** Table, columns and row filter for one user and one shape request. Throws `AccessError`. */
  resolve(model: string, auth: unknown, request?: ShapeRequest): ResolvedShape
}

/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export function createReadAccess(schema: SchemaDef): ReadAccess {
  const compiler = new PolicyCompiler(schema)
  const models = new Map<string, ModelInfo>()
  for (const name of Object.keys(schema.models)) models.set(name, analyze(compiler, name))

  const report: ModelReport[] = [...models.values()].map((m) =>
    m.blocked ? { model: m.name, readable: false, reason: m.blocked } : { model: m.name, readable: true },
  )

  return {
    report,
    resolve(model, auth, request = {}) {
      const info = models.get(model)
      if (!info) throw new AccessError('NOT_FOUND', `Unknown model "${model}"`)
      if (info.blocked || !info.policy) {
        throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced: ${info.blocked}`)
      }

      const fields = selectFields(info, request.select)
      const filter = request.where ? parseWhere(schema, info, request.where) : []

      let result
      try {
        result = buildWhere(compiler, info.policy, auth, filter)
      } catch (err) {
        if (err instanceof UnsupportedPolicyError) {
          throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced for this user: ${err.message}`)
        }
        throw err
      }
      if (result.kind === 'none') throw new AccessError('DENIED', `No rows of "${model}" are readable for this user`)

      return {
        table: electricTableName(tableOf(schema, model)),
        columns: fields.map((f) => info.columns[f]!),
        ...(result.kind === 'where' ? { where: result.where } : {}),
        params: result.kind === 'where' ? result.params : [],
      }
    },
  }
}

function analyze(compiler: PolicyCompiler, name: string): ModelInfo {
  const schema = compiler.schema
  const def = schema.models[name]!
  const columns: Record<string, string> = {}
  const readable = new Set<string>()
  const fieldPolicyFields: string[] = []
  const omitted: string[] = []
  for (const field of Object.values(def.fields)) {
    if (!isColumnField(field)) continue
    columns[field.name] = columnOf(field)
    if (field.omit) omitted.push(field.name)
    else if (hasFieldReadPolicy(field)) fieldPolicyFields.push(field.name)
    else readable.add(field.name)
  }
  const info: ModelInfo = {
    name,
    columns,
    readable,
    idFields: [...def.idFields],
    fields: def.fields,
    fieldPolicyFields,
    omitted,
  }

  const blocker = modelBlocker(schema, name)
  if (blocker) return { ...info, blocked: blocker }
  const hiddenId = info.idFields.find((id) => !readable.has(id))
  if (hiddenId) {
    return { ...info, blocked: `id field "${hiddenId}" is hidden (@omit or field policy), but Electric needs the primary key` }
  }
  try {
    return { ...info, policy: compiler.policy(name, 'read') }
  } catch (err) {
    if (err instanceof UnsupportedPolicyError) return { ...info, blocked: err.message }
    throw err
  }
}

function selectFields(info: ModelInfo, select: readonly string[] | undefined): string[] {
  if (!select) {
    if (info.fieldPolicyFields.length > 0) {
      throw new AccessError(
        'BAD_REQUEST',
        `"${info.name}" has field-level read policies on ${list(info.fieldPolicyFields)}, which are not supported yet. ` +
          `Pass an explicit select without them.`,
      )
    }
    return [...info.readable]
  }
  const bad = select.filter((f) => !info.readable.has(f))
  if (bad.length > 0) throw new AccessError('BAD_REQUEST', `Cannot select ${list(bad)} on "${info.name}": ${reasons(info, bad)}`)
  const all = new Set([...info.idFields, ...select])
  // keep schema order for stable shapes
  return Object.keys(info.columns).filter((f) => all.has(f))
}

function parseWhere(schema: SchemaDef, info: ModelInfo, where: ShapeWhere): Bound[] {
  if (typeof where !== 'object' || where === null || Array.isArray(where)) {
    throw new AccessError('BAD_REQUEST', 'where must be an object')
  }
  const out: Bound[] = []
  for (const [field, raw] of Object.entries(where)) {
    if (!info.readable.has(field)) {
      throw new AccessError('BAD_REQUEST', `Cannot filter on "${info.name}.${field}": ${reasons(info, [field])}`)
    }
    const fieldDef = info.fields[field]!
    if (fieldDef.array || fieldDef.type === 'Json' || fieldDef.type === 'Bytes' || schema.typeDefs?.[fieldDef.type]) {
      throw new AccessError('BAD_REQUEST', `Filtering on "${info.name}.${field}" (${fieldDef.type}${fieldDef.array ? '[]' : ''}) is not supported`)
    }
    const col = columnInfo(schema, info.name, field)
    const isNull: Bound = not({ k: 'notnull', col })
    if (raw === null) {
      out.push(isNull)
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      const keys = Object.keys(raw)
      if (keys.length === 1 && keys[0] === 'in' && Array.isArray((raw as { in: unknown }).in)) {
        const values = (raw as { in: unknown[] }).in.map((v) => checkValue(info.name, fieldDef, v))
        out.push(values.length === 0 ? { k: 'const', value: false } : { k: 'in', col, values })
      } else if (keys.length === 1 && keys[0] === 'equals') {
        const v = (raw as { equals: unknown }).equals
        out.push(v === null ? isNull : { k: 'cmp', col, op: '==', value: checkValue(info.name, fieldDef, v) })
      } else {
        throw new AccessError('BAD_REQUEST', `Unsupported filter on "${info.name}.${field}": only a value, null, { equals } or { in: [...] }`)
      }
    } else {
      out.push({ k: 'cmp', col, op: '==', value: checkValue(info.name, fieldDef, raw) })
    }
  }
  return [and(out)]
}

function checkValue(model: string, field: FieldDef, value: unknown): SqlValue {
  const fail = () => {
    throw new AccessError('BAD_REQUEST', `Invalid value for "${model}.${field.name}" (${field.type}): ${JSON.stringify(value)}`)
  }
  if (field.array || field.type === 'Json' || field.type === 'Bytes') {
    throw new AccessError('BAD_REQUEST', `Filtering on "${model}.${field.name}" (${field.type}${field.array ? '[]' : ''}) is not supported`)
  }
  switch (field.type) {
    case 'Int':
    case 'Float':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail()
      return value as number
    case 'Boolean':
      if (typeof value !== 'boolean') fail()
      return value as boolean
    case 'BigInt':
    case 'Decimal':
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) fail()
      return value as string
    case 'DateTime':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail()
      return new Date(value as string)
    default:
      // String and enums
      if (typeof value !== 'string') fail()
      return value as string
  }
}

function reasons(info: ModelInfo, fields: string[]): string {
  return fields
    .map((f) => {
      if (info.omitted.includes(f)) return `"${f}" is @omit`
      if (info.fieldPolicyFields.includes(f)) return `"${f}" has a field-level read policy (not supported yet)`
      if (info.fields[f]?.relation) return `"${f}" is a relation`
      if (info.fields[f]) return `"${f}" is not a plain column`
      return `"${f}" does not exist`
    })
    .join(', ')
}

function list(items: string[]): string {
  return items.map((i) => `"${i}"`).join(', ')
}
