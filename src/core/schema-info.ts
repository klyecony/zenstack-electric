import type { AttributeApplication, FieldDef, ModelDef, SchemaDef } from '@zenstackhq/schema'
import { UnsupportedPolicyError } from './errors.js'

/** A table, possibly schema-qualified. */
export type TableRef = { schema?: string; name: string }

/** A plain column of a table. */
export type Column = {
  model: string
  field: string
  column: string
  type: string
  nullable: boolean
  /** scalar list (`String[]`) */
  array: boolean
  /**
   * Set for enum columns: member name -> database value. Electric only compares
   * enums after a cast to text, so these columns are emitted as `"col"::text`.
   */
  enumValues?: Record<string, string>
}

/**
 * One step from a table to a related table, expressed as
 * `(local...) IN (SELECT remote... FROM table ...)`.
 */
export type Hop = {
  /** relation field on the source model (for messages) */
  field: string
  fromModel: string
  /** target model; undefined for the join table of an implicit many-to-many relation */
  toModel?: string
  table: TableRef
  /** columns on the source table */
  local: string[]
  /** columns on the target table, same order as `local` */
  remote: string[]
  /** some local column can be NULL */
  localNullable: boolean
  /** some remote column can be NULL */
  remoteNullable: boolean
  /** the source table holds the foreign key */
  owned: boolean
  /** to-one only: the related row can be missing (optional FK, or FK held by the other side) */
  canBeMissing: boolean
  toMany: boolean
}

/** A column reached through zero or more to-one relations. */
export type ColumnPath = Column & { hops: Hop[] }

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
  return withSchema(schema, def, name)
}

function withSchema(schema: SchemaDef, def: ModelDef, name: string): TableRef {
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
  if (def.isView) return 'views cannot be synced by Electric'
  if (schema.provider.type !== 'postgresql') return `Electric needs PostgreSQL, the schema uses ${schema.provider.type}`
  return undefined
}

export function columnInfo(schema: SchemaDef, model: string, field: string): Column {
  const fieldDef = requireField(schema, model, field)
  if (!isColumnField(fieldDef)) {
    const what = fieldDef.relation ? 'a relation' : fieldDef.computed ? 'a computed field' : 'not a plain column'
    throw new UnsupportedPolicyError(`"${model}.${field}" is ${what} and cannot be used as a value here`)
  }
  if (isTypedJson(schema, fieldDef)) {
    throw new UnsupportedPolicyError(`"${model}.${field}" is a JSON field; Electric cannot filter on JSON`)
  }
  const enumDef = schema.enums?.[fieldDef.type]
  return {
    model,
    field,
    column: columnOf(fieldDef),
    type: fieldDef.type,
    nullable: !!fieldDef.optional,
    array: !!fieldDef.array,
    ...(enumDef ? { enumValues: enumDef.values } : {}),
  }
}

function isTypedJson(schema: SchemaDef, field: FieldDef): boolean {
  return field.type === 'Json' || !!schema.typeDefs?.[field.type]
}

function columnsOf(schema: SchemaDef, model: string, fields: readonly string[]): { names: string[]; nullable: boolean } {
  const defs = fields.map((f) => requireField(schema, model, f))
  return { names: defs.map(columnOf), nullable: defs.some((d) => !!d.optional) }
}

/**
 * Resolves a relation field into hops: one hop for to-one and one-to-many
 * relations, two hops (through the join table) for implicit many-to-many.
 */
export function resolveRelation(schema: SchemaDef, model: string, field: string): Hop[] {
  const fieldDef = requireField(schema, model, field)
  const relation = fieldDef.relation
  if (!relation) throw new UnsupportedPolicyError(`"${model}.${field}" is not a relation`)
  const toModel = fieldDef.type
  const blocker = modelBlocker(schema, toModel)
  if (blocker) throw new UnsupportedPolicyError(`relation "${model}.${field}" points to "${toModel}": ${blocker}`)
  // inherited relation: its keys live in the base model's table
  if (fieldDef.originModel && fieldDef.originModel !== model) {
    return [baseHop(schema, model, fieldDef.originModel), ...resolveRelation(schema, fieldDef.originModel, field)]
  }
  const table = tableOf(schema, toModel)
  const toMany = !!fieldDef.array

  // this side holds the foreign key
  if (relation.fields && relation.references) {
    const local = columnsOf(schema, model, relation.fields)
    const remote = columnsOf(schema, toModel, relation.references)
    return [
      {
        field,
        fromModel: model,
        toModel,
        table,
        local: local.names,
        remote: remote.names,
        localNullable: local.nullable,
        remoteNullable: remote.nullable,
        owned: true,
        canBeMissing: local.nullable,
        toMany: false,
      },
    ]
  }

  const opposite = relation.opposite ? requireField(schema, toModel, relation.opposite) : undefined
  const oppRel = opposite?.relation

  // implicit many-to-many through a join table with columns A and B
  if (toMany && opposite?.array) return manyToMany(schema, model, field, toModel, opposite)

  // the other side holds the foreign key (one-to-many, or the back side of a one-to-one)
  if (!oppRel?.fields || !oppRel.references) {
    throw new UnsupportedPolicyError(`cannot resolve the foreign key of relation "${model}.${field}"`)
  }
  const local = columnsOf(schema, model, oppRel.references)
  const remote = columnsOf(schema, toModel, oppRel.fields)
  return [
    {
      field,
      fromModel: model,
      toModel,
      table,
      local: local.names,
      remote: remote.names,
      localNullable: local.nullable,
      remoteNullable: remote.nullable,
      owned: false,
      canBeMissing: true,
      toMany,
    },
  ]
}

/**
 * From a polymorphic sub model's table to the table of one of its base models.
 * Both hold the same id, and the base row always exists.
 */
export function baseHop(schema: SchemaDef, model: string, base: string): Hop {
  const ids = requireModel(schema, model).idFields
  const local = ids.map((f) => columnOf(requireField(schema, model, f)))
  const remote = ids.map((f) => columnOf(requireField(schema, base, f)))
  return {
    field: `(base ${base})`,
    fromModel: model,
    toModel: base,
    table: tableOf(schema, base),
    local,
    remote,
    localNullable: false,
    remoteNullable: false,
    owned: true,
    canBeMissing: false,
    toMany: false,
  }
}

/** The base models of `model`, nearest first. */
export function ancestors(schema: SchemaDef, model: string): string[] {
  const out: string[] = []
  let current = requireModel(schema, model).baseModel
  while (current) {
    out.push(current)
    current = requireModel(schema, current).baseModel
  }
  return out
}

/** Direct and indirect sub models of `model`, each with its direct base. */
export function descendants(schema: SchemaDef, model: string): { model: string; base: string }[] {
  const out: { model: string; base: string }[] = []
  for (const sub of requireModel(schema, model).subModels ?? []) {
    out.push({ model: sub, base: model }, ...descendants(schema, sub))
  }
  return out
}

/** The discriminator column of a delegate model and the value that marks rows of `sub`. */
export function discriminator(schema: SchemaDef, base: string, sub: string): { column: Column; value: string } {
  const def = requireModel(schema, base)
  const field = Object.values(def.fields).find((f) => f.isDiscriminator && isColumnField(f))
  if (!field) throw new UnsupportedPolicyError(`"${base}" has no discriminator field`)
  return { column: columnInfo(schema, base, field.name), value: requireModel(schema, sub).delegateMap ?? sub }
}

/** Mirrors ZenStack's naming of implicit many-to-many join tables. */
function manyToMany(schema: SchemaDef, model: string, field: string, toModel: string, opposite: FieldDef): Hop[] {
  const relationName = requireField(schema, model, field).relation?.name
  const sorted = [model, toModel].sort()
  let order: [string, string]
  if (model !== toModel) order = sorted[0] === model ? ['A', 'B'] : ['B', 'A']
  else order = [field, opposite.name].sort()[0] === field ? ['A', 'B'] : ['B', 'A']
  const [parentFk, otherFk] = order

  const parentIds = requireModel(schema, model).idFields
  const otherIds = requireModel(schema, toModel).idFields
  if (parentIds.length !== 1 || otherIds.length !== 1) {
    throw new UnsupportedPolicyError(`many-to-many relation "${model}.${field}" needs single-field ids on both models`)
  }
  const joinName = relationName ? `_${relationName}` : `_${sorted[0]}To${sorted[1]}`
  const joinTable = withSchema(schema, requireModel(schema, model), joinName)
  const parentPk = columnOf(requireField(schema, model, parentIds[0]!))
  const otherPk = columnOf(requireField(schema, toModel, otherIds[0]!))
  return [
    {
      field,
      fromModel: model,
      table: joinTable,
      local: [parentPk],
      remote: [parentFk],
      localNullable: false,
      remoteNullable: false,
      owned: false,
      canBeMissing: true,
      toMany: true,
    },
    {
      field,
      fromModel: joinName,
      toModel,
      table: tableOf(schema, toModel),
      local: [otherFk],
      remote: [otherPk],
      localNullable: false,
      remoteNullable: false,
      owned: true,
      canBeMissing: false,
      toMany: false,
    },
  ]
}

/**
 * Resolves `a.b.c` starting at `model` into to-one hops and a final column.
 * A path that ends in a relation means that relation's id, as in ZenStack.
 */
export function resolvePath(schema: SchemaDef, model: string, members: readonly string[]): ColumnPath {
  const hops: Hop[] = []
  let current = model
  for (let i = 0; i < members.length; i++) {
    const name = members[i]!
    let fieldDef = requireField(schema, current, name)
    const last = i === members.length - 1
    // an inherited scalar lives in the base model's table (relations handle this themselves)
    if (!fieldDef.relation && fieldDef.originModel && fieldDef.originModel !== current) {
      hops.push(baseHop(schema, current, fieldDef.originModel))
      current = fieldDef.originModel
      fieldDef = requireField(schema, current, name)
    }
    if (fieldDef.relation) {
      if (fieldDef.array) {
        throw new UnsupportedPolicyError(`"${current}.${name}" is a to-many relation and has no single value; use a collection predicate`)
      }
      hops.push(...resolveRelation(schema, current, name))
      current = fieldDef.type
      if (last) {
        const idField = requireModel(schema, current).idFields[0]
        if (!idField) throw new UnsupportedPolicyError(`model "${current}" has no id field`)
        return finishPath(schema, hops, current, idField)
      }
      continue
    }
    if (!last) throw new UnsupportedPolicyError(`"${current}.${name}" is not a relation`)
    return finishPath(schema, hops, current, name)
  }
  throw new UnsupportedPolicyError('empty field path')
}

function finishPath(schema: SchemaDef, hops: Hop[], model: string, field: string): ColumnPath {
  const column = columnInfo(schema, model, field)
  // `owner.id` only reads back the foreign key: use `ownerId` and skip the hop
  const last = hops[hops.length - 1]
  if (last && last.owned && !last.toMany && last.toModel === model) {
    const index = last.remote.indexOf(column.column)
    if (index >= 0) {
      const fkColumn = last.local[index]!
      const fkField = Object.values(requireModel(schema, last.fromModel).fields).find(
        (f) => isColumnField(f) && columnOf(f) === fkColumn,
      )
      if (fkField) return finishPath(schema, hops.slice(0, -1), last.fromModel, fkField.name)
    }
  }
  return { ...column, hops }
}

/** Hops for the relation chain `a.b.c`, where every member is a relation. */
export function resolveChain(schema: SchemaDef, model: string, members: readonly string[]): { hops: Hop[]; model: string } {
  const hops: Hop[] = []
  let current = model
  for (const name of members) {
    const fieldDef = requireField(schema, current, name)
    if (!fieldDef.relation) throw new UnsupportedPolicyError(`"${current}.${name}" is not a relation`)
    hops.push(...resolveRelation(schema, current, name))
    current = fieldDef.type
  }
  return { hops, model: current }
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
