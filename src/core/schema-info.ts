import type { AttributeApplication, FieldDef, ModelDef, SchemaDef } from '@zenstackhq/schema'
import { UnsupportedPolicyError } from './errors.js'

/** A table, possibly schema-qualified. */
export type TableRef = { schema?: string; name: string }

/** One hop through a to-one relation, expressed as `localColumn IN (SELECT remoteColumn FROM table ...)`. */
export type Hop = {
  /** relation field name on the source model (for messages) */
  field: string
  fromModel: string
  toModel: string
  table: TableRef
  /** column on the source table */
  localColumn: string
  /** column on the target table */
  remoteColumn: string
  /** the source model holds the foreign key */
  owned: boolean
  /** the related row can be missing (optional FK, or relation owned by the other side) */
  canBeMissing: boolean
}

/** A column of the model, reached through zero or more to-one relations. */
export type ColumnPath = {
  hops: Hop[]
  model: string
  field: string
  column: string
  type: string
  nullable: boolean
}

function literalArg(attr: AttributeApplication | undefined, name: string): string | undefined {
  const arg = attr?.args?.find((a) => a.name === name) ?? attr?.args?.[0]
  const value = arg?.value
  return value && value.kind === 'literal' && typeof value.value === 'string' ? value.value : undefined
}

export function requireModel(schema: SchemaDef, model: string): ModelDef {
  const def = schema.models[model]
  if (!def) throw new UnsupportedPolicyError(`Unknown model "${model}"`)
  return def
}

export function requireField(schema: SchemaDef, model: string, field: string): FieldDef {
  const def = requireModel(schema, model).fields[field]
  if (!def) throw new UnsupportedPolicyError(`Unknown field "${model}.${field}"`)
  return def
}

/** Table of a model, honoring `@@map` and `@@schema` like ZenStack does. */
export function tableOf(schema: SchemaDef, model: string): TableRef {
  const def = requireModel(schema, model)
  const name = literalArg(def.attributes?.find((a) => a.name === '@@map'), 'name') ?? model
  const schemaAttr = def.attributes?.find((a) => a.name === '@@schema')
  const pgSchema = schemaAttr ? literalArg(schemaAttr, 'map') : schema.provider.defaultSchema
  return pgSchema && pgSchema !== 'public' ? { schema: pgSchema, name } : { name }
}

/** Column of a field, honoring `@map`. */
export function columnOf(field: FieldDef): string {
  return literalArg(field.attributes?.find((a) => a.name === '@map'), 'name') ?? field.name
}

/** A field that exists as a plain column in the model's own table. */
export function isColumnField(field: FieldDef): boolean {
  return !field.relation && !field.computed && field.type !== 'Unsupported' && !field.originModel
}

export function hasFieldReadPolicy(field: FieldDef): boolean {
  return (field.attributes ?? []).some((attr) => {
    if (attr.name !== '@allow' && attr.name !== '@deny') return false
    const ops = attr.args?.[0]?.value
    if (!ops || ops.kind !== 'literal' || typeof ops.value !== 'string') return true
    return ops.value.split(',').some((op) => ['read', 'all'].includes(op.trim()))
  })
}

/** Reasons a whole model cannot be served as a shape, regardless of its policies. */
export function modelBlocker(schema: SchemaDef, model: string): string | undefined {
  const def = requireModel(schema, model)
  if (def.isDelegate || def.baseModel) return 'polymorphic models (@@delegate) are not supported yet'
  if (def.isView) return 'views cannot be synced by Electric'
  if (schema.provider.type !== 'postgresql') return `Electric needs PostgreSQL, the schema uses ${schema.provider.type}`
  return undefined
}

/** Resolves one to-one relation hop from `model` through `field`. */
export function resolveHop(schema: SchemaDef, model: string, field: string): Hop {
  const fieldDef = requireField(schema, model, field)
  const relation = fieldDef.relation
  if (!relation) throw new UnsupportedPolicyError(`"${model}.${field}" is not a relation`)
  if (fieldDef.array) {
    throw new UnsupportedPolicyError(
      `"${model}.${field}" is a to-many relation; collection predicates (?[...], ![...], ^[...]) are not supported yet`,
    )
  }
  const toModel = fieldDef.type
  if (modelBlocker(schema, toModel)) {
    throw new UnsupportedPolicyError(`relation "${model}.${field}" points to "${toModel}": ${modelBlocker(schema, toModel)}`)
  }

  if (relation.fields && relation.references) {
    if (relation.fields.length !== 1) {
      throw new UnsupportedPolicyError(`relation "${model}.${field}" uses a compound foreign key, which is not supported yet`)
    }
    const fkField = requireField(schema, model, relation.fields[0]!)
    const pkField = requireField(schema, toModel, relation.references[0]!)
    return {
      field,
      fromModel: model,
      toModel,
      table: tableOf(schema, toModel),
      localColumn: columnOf(fkField),
      remoteColumn: columnOf(pkField),
      owned: true,
      canBeMissing: !!fkField.optional,
    }
  }

  // The other side owns the foreign key (back side of a one-to-one).
  const opposite = relation.opposite ? requireField(schema, toModel, relation.opposite) : undefined
  const oppRel = opposite?.relation
  if (!oppRel?.fields || !oppRel.references) {
    throw new UnsupportedPolicyError(`cannot resolve the foreign key of relation "${model}.${field}"`)
  }
  if (oppRel.fields.length !== 1) {
    throw new UnsupportedPolicyError(`relation "${model}.${field}" uses a compound foreign key, which is not supported yet`)
  }
  return {
    field,
    fromModel: model,
    toModel,
    table: tableOf(schema, toModel),
    localColumn: columnOf(requireField(schema, model, oppRel.references[0]!)),
    remoteColumn: columnOf(requireField(schema, toModel, oppRel.fields[0]!)),
    owned: false,
    canBeMissing: true,
  }
}

/** Resolves `a.b.c` starting at `model` into relation hops and a final column. */
export function resolvePath(schema: SchemaDef, model: string, members: string[]): ColumnPath {
  const hops: Hop[] = []
  let current = model
  for (let i = 0; i < members.length; i++) {
    const name = members[i]!
    const fieldDef = requireField(schema, current, name)
    const last = i === members.length - 1
    if (fieldDef.relation) {
      const hop = resolveHop(schema, current, name)
      hops.push(hop)
      current = hop.toModel
      if (last) {
        // A bare relation used as a value means its id (ZenStack compares relations by id).
        const idFields = requireModel(schema, current).idFields
        if (idFields.length !== 1) {
          throw new UnsupportedPolicyError(`comparing relation "${name}" needs a single id field on "${current}"`)
        }
        return toColumnPath(schema, hops, current, idFields[0]!)
      }
      continue
    }
    if (!last) throw new UnsupportedPolicyError(`"${current}.${name}" is not a relation`)
    return toColumnPath(schema, hops, current, name)
  }
  throw new UnsupportedPolicyError('empty field path')
}

function toColumnPath(schema: SchemaDef, hops: Hop[], model: string, field: string): ColumnPath {
  const fieldDef = requireField(schema, model, field)
  if (!isColumnField(fieldDef)) {
    throw new UnsupportedPolicyError(`"${model}.${field}" is not a plain column (computed, inherited or unsupported)`)
  }
  // Skip the last hop if it only reads back the foreign key: `owner.id` -> `ownerId`.
  const last = hops[hops.length - 1]
  if (last && last.owned && last.remoteColumn === columnOf(fieldDef)) {
    const fkModel = last.fromModel
    const fkField = Object.values(requireModel(schema, fkModel).fields).find(
      (f) => isColumnField(f) && columnOf(f) === last.localColumn,
    )
    if (fkField) return toColumnPath(schema, hops.slice(0, -1), fkModel, fkField.name)
  }
  return {
    hops,
    model,
    field,
    column: columnOf(fieldDef),
    type: fieldDef.type,
    nullable: !!fieldDef.optional,
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export function quoteTable(table: TableRef): string {
  return table.schema ? `${quoteIdent(table.schema)}.${quoteIdent(table.name)}` : quoteIdent(table.name)
}

/** The `table` value Electric expects: `schema.table` or `table`. */
export function electricTableName(table: TableRef): string {
  const part = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) ? s : quoteIdent(s))
  return table.schema ? `${part(table.schema)}.${part(table.name)}` : part(table.name)
}
