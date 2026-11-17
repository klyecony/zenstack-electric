import type { FieldDef, GetModels, SchemaDef } from '@zenstackhq/schema'

type Fields<S extends SchemaDef, M extends GetModels<S>> = S['models'][M]['fields']

/** Fields that exist as plain columns and are not `@omit`. */
export type ReadableField<S extends SchemaDef, M extends GetModels<S>> = {
  [K in keyof Fields<S, M>]: Fields<S, M>[K] extends { relation: object }
    ? never
    : Fields<S, M>[K] extends { omit: true }
      ? never
      : Fields<S, M>[K] extends { computed: true }
        ? never
        : Fields<S, M>[K] extends { type: 'Unsupported' }
          ? never
          : K
}[keyof Fields<S, M>] &
  string

type EnumValues<S extends SchemaDef, E> = S['enums'] extends Record<string, unknown>
  ? E extends keyof S['enums']
    ? S['enums'][E] extends { values: infer V }
      ? V[keyof V]
      : string
    : never
  : never

type BaseType<S extends SchemaDef, T> = T extends 'String'
  ? string
  : T extends 'Int' | 'Float'
    ? number
    : T extends 'BigInt'
      ? bigint
      : T extends 'Boolean'
        ? boolean
        : T extends 'DateTime'
          ? Date
          : T extends 'Decimal'
            ? string
            : T extends 'Json'
              ? unknown
              : T extends 'Bytes'
                ? string
                : [EnumValues<S, T>] extends [never]
                  ? unknown
                  : EnumValues<S, T>

type FieldType<S extends SchemaDef, F extends FieldDef> =
  | (F extends { array: true } ? BaseType<S, F['type']>[] : BaseType<S, F['type']>)
  | (F extends { optional: true } ? null : never)

/** A full row: every readable field. */
export type ModelRow<S extends SchemaDef, M extends GetModels<S>> = {
  [K in ReadableField<S, M>]: FieldType<S, Fields<S, M>[K]>
}

export type IdField<S extends SchemaDef, M extends GetModels<S>> = S['models'][M]['idFields'][number] &
  ReadableField<S, M>

export type Select<S extends SchemaDef, M extends GetModels<S>> = { [K in ReadableField<S, M>]?: true }

/** Row type for a selection: selected fields plus id fields. */
export type SelectedRow<S extends SchemaDef, M extends GetModels<S>, Sel> = [Sel] extends [undefined]
  ? ModelRow<S, M>
  : Pick<ModelRow<S, M>, (keyof Sel & ReadableField<S, M>) | IdField<S, M>>

/** Small filter on the model's own columns, AND-ed with the policy. */
export type Where<S extends SchemaDef, M extends GetModels<S>> = {
  [K in ReadableField<S, M>]?: WhereValue<FieldType<S, Fields<S, M>[K]>>
}

type Plain<T> = T extends Date ? Date | string : T extends bigint ? bigint | string : T
type WhereValue<T> = Plain<T> | { equals: Plain<T> } | { in: Exclude<Plain<T>, null>[] }
