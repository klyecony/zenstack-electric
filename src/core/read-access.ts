import type { FieldDef, SchemaDef } from '@zenstackhq/schema'
import { fieldCondition, modelCondition, onColumn } from './bind.js'
import { PolicyCompiler, type CompilerOptions } from './compile.js'
import { and, not, toWhere, type Bound, type SqlValue } from './emit.js'
import { AccessError, UnsupportedPolicyError } from './errors.js'
import { shapeParts, type ShapePartInfo } from './parts.js'
import {
  ancestors,
  columnOf,
  discriminator,
  electricTableName,
  hasFieldReadPolicy,
  isColumnField,
  modelBlocker,
  requireField,
  resolvePath,
  tableOf,
} from './schema-info.js'

/** Simple filter on the model's fields: equality, `null`, or `{ in: [...] }`, all AND-ed. */
export type ShapeWhere = Record<string, unknown>

export type ShapeRequest = {
  /**
   * Which part of the model to read (see `shapeParts`). Defaults to the root
   * part: the model's own table.
   */
  part?: string
  /** Fields to sync. Defaults to all readable fields. Id fields are always added. */
  select?: readonly string[]
  /** Narrows the root part further. Always AND-ed with the policy. */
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

export type ReadAccessOptions = CompilerOptions

export type ModelReport = { model: string; readable: true } | { model: string; readable: false; reason: string }

export type ReadAccess = {
  /** One entry per model: can it be synced, and if not, why. */
  readonly report: ModelReport[]
  /** The shapes a model is read as. Needs no user: it only depends on the schema. */
  parts(model: string, select?: readonly string[]): ShapePartInfo[]
  /** Table, columns and row filter for one user and one part of a model. Throws `AccessError`. */
  resolve(model: string, auth: unknown, request?: ShapeRequest): ResolvedShape
}

/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export function createReadAccess(schema: SchemaDef, options: ReadAccessOptions = {}): ReadAccess {
  const compiler = new PolicyCompiler(schema, options)
  const blocked = new Map<string, string>()
  for (const name of Object.keys(schema.models)) {
    const reason = whyBlocked(compiler, name)
    if (reason) blocked.set(name, reason)
  }
  // a sub model needs its base models: their tables hold the inherited fields
  for (const name of Object.keys(schema.models)) {
    if (blocked.has(name)) continue
    const base = ancestors(schema, name).find((b) => blocked.has(b))
    if (base) blocked.set(name, `base model "${base}" cannot be synced: ${blocked.get(base)}`)
  }

  const report: ModelReport[] = Object.keys(schema.models).map((model) =>
    blocked.has(model) ? { model, readable: false, reason: blocked.get(model)! } : { model, readable: true },
  )

  const requireReadable = (model: string, forModel = model) => {
    const reason = blocked.get(model)
    if (!reason) return
    const subject = model === forModel ? `Model "${model}"` : `Part "${model}" of "${forModel}"`
    throw new AccessError('UNSUPPORTED', `${subject} cannot be synced: ${reason}`)
  }

  return {
    report,
    parts: (model, select) => shapeParts(schema, model, select),
    resolve(model, auth, request = {}) {
      if (!schema.models[model]) throw new AccessError('NOT_FOUND', `Unknown model "${model}"`)
      // the policies were compiled with these fields null: a user with one set would get the wrong rows
      for (const field of compiler.absentAuthFields) {
        const value = auth != null && typeof auth === 'object' ? (auth as Record<string, unknown>)[field] : undefined
        if (value != null) {
          throw new AccessError('DENIED', `auth().${field} is set, but shapes are read without it (absentAuthFields)`)
        }
      }
      requireReadable(model)

      const parts = shapeParts(schema, model, request.select)
      const part = request.part === undefined ? parts[0]! : parts.find((p) => p.name === request.part)
      if (!part) throw new AccessError('BAD_REQUEST', `"${model}" has no part "${request.part}" for this select`)
      requireReadable(part.model, model)
      if (request.where && part.kind !== 'root') {
        throw new AccessError('BAD_REQUEST', 'where can only be used on the root part of a model')
      }

      let result
      try {
        const policy = partCondition(compiler, model, part, auth)
        // the policy decides first: if nothing is allowed, the client filter is irrelevant
        const empty = toWhere(policy).kind === 'none'
        const filter = request.where ? parseWhere(schema, model, request.where) : []
        result = empty ? ({ kind: 'none' } as const) : toWhere(and([policy, ...filter]))
      } catch (err) {
        if (err instanceof UnsupportedPolicyError) {
          throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced for this user: ${err.message}`)
        }
        throw err
      }
      if (result.kind === 'none' && part.kind === 'root') {
        throw new AccessError('DENIED', `No rows of "${model}" are readable for this user`)
      }

      const fields = [...part.key, ...part.fields]
      return {
        table: electricTableName(tableOf(schema, part.model)),
        columns: fields.map((f) => columnOf(requireField(schema, part.model, f))),
        // a joined part without readable rows is an empty shape, not an error: its fields are just missing
        ...(result.kind === 'where' ? { where: result.where } : result.kind === 'none' ? { where: 'false' } : {}),
        params: result.kind === 'where' ? result.params : [],
      }
    },
  }
}

/** The condition on a part's table: the policy of that table's model, plus what makes the part specific. */
function partCondition(compiler: PolicyCompiler, model: string, part: ShapePartInfo, auth: unknown): Bound {
  const schema = compiler.schema
  const conditions: Bound[] = [modelCondition(compiler, part.model, auth)]
  if (part.kind === 'field') conditions.push(fieldCondition(compiler, part.model, part.fields[0]!, auth))

  // a base table also holds rows of other sub models: keep those of this model
  const chain = [model, ...ancestors(schema, model)]
  const level = chain.indexOf(part.model)
  if (level > 0) {
    const { column, value } = discriminator(schema, part.model, chain[level - 1]!)
    conditions.push({ k: 'cmp', col: column, op: '==', value })
  }
  return and(conditions)
}

function whyBlocked(compiler: PolicyCompiler, name: string): string | undefined {
  const schema = compiler.schema
  const def = schema.models[name]!
  const blocker = modelBlocker(schema, name)
  if (blocker) return blocker
  const hiddenId = def.idFields.find((id) => {
    const field = def.fields[id]!
    return field.omit || hasFieldReadPolicy(field)
  })
  if (hiddenId) return `id field "${hiddenId}" is hidden (@omit or field policy), but Electric needs the primary key`
  try {
    compiler.policy(name, 'read')
    for (const field of Object.values(def.fields)) {
      if (isColumnField(field) && !field.omit && hasFieldReadPolicy(field)) compiler.fieldPolicy(name, field.name)
    }
  } catch (err) {
    if (err instanceof UnsupportedPolicyError) return err.message
    throw err
  }
  return undefined
}

function parseWhere(schema: SchemaDef, model: string, where: ShapeWhere): Bound[] {
  if (typeof where !== 'object' || where === null || Array.isArray(where)) {
    throw new AccessError('BAD_REQUEST', 'where must be an object')
  }
  const fields = requireFields(schema, model)
  const out: Bound[] = []
  for (const [field, raw] of Object.entries(where)) {
    const fieldDef = fields[field]
    const reason = !fieldDef
      ? 'it does not exist'
      : fieldDef.relation
        ? 'it is a relation'
        : fieldDef.omit
          ? 'it is @omit'
          : hasFieldReadPolicy(fieldDef)
            ? 'it has a field-level read policy'
            : fieldDef.computed || fieldDef.type === 'Unsupported'
              ? 'it is not a plain column'
              : undefined
    if (!fieldDef || reason) throw new AccessError('BAD_REQUEST', `Cannot filter on "${model}.${field}": ${reason}`)
    if (fieldDef.array || fieldDef.type === 'Json' || fieldDef.type === 'Bytes' || schema.typeDefs?.[fieldDef.type]) {
      throw new AccessError('BAD_REQUEST', `Filtering on "${model}.${field}" (${fieldDef.type}${fieldDef.array ? '[]' : ''}) is not supported`)
    }
    // inherited fields live in a base table and are reached like a relation
    const path = resolvePath(schema, model, [field])
    const leaf = (bound: Bound) => onColumn(path, bound)
    const isNull: Bound = not(leaf({ k: 'notnull', col: path }))
    if (raw === null) {
      out.push(isNull)
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      const keys = Object.keys(raw)
      if (keys.length === 1 && keys[0] === 'in' && Array.isArray((raw as { in: unknown }).in)) {
        const values = (raw as { in: unknown[] }).in.map((v) => checkValue(model, fieldDef, v))
        out.push(values.length === 0 ? { k: 'const', value: false } : leaf({ k: 'in', col: path, values }))
      } else if (keys.length === 1 && keys[0] === 'equals') {
        const v = (raw as { equals: unknown }).equals
        out.push(v === null ? isNull : leaf({ k: 'cmp', col: path, op: '==', value: checkValue(model, fieldDef, v) }))
      } else {
        throw new AccessError('BAD_REQUEST', `Unsupported filter on "${model}.${field}": only a value, null, { equals } or { in: [...] }`)
      }
    } else {
      out.push(leaf({ k: 'cmp', col: path, op: '==', value: checkValue(model, fieldDef, raw) }))
    }
  }
  return [and(out)]
}

function requireFields(schema: SchemaDef, model: string): Record<string, FieldDef> {
  return schema.models[model]!.fields
}

function checkValue(model: string, field: FieldDef, value: unknown): SqlValue {
  const fail = () => {
    throw new AccessError('BAD_REQUEST', `Invalid value for "${model}.${field.name}" (${field.type}): ${JSON.stringify(value)}`)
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
