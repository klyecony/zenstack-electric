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

/** A row of the model: every readable field, including the ones inherited from base models. */
export type ModelRow<S extends SchemaDef, M extends GetModels<S>> = {
  [K in ReadableField<S, M>]: FieldType<S, Fields<S, M>[K]>
}

export type IdField<S extends SchemaDef, M extends GetModels<S>> = S['models'][M]['idFields'][number] &
  ReadableField<S, M>

/** Fields stored in the model's own table (not inherited from a base model). */
export type OwnField<S extends SchemaDef, M extends GetModels<S>> = {
  [K in ReadableField<S, M>]: Fields<S, M>[K] extends { originModel: string } ? never : K
}[ReadableField<S, M>]

/** Sub models of a polymorphic model, at any depth. */
export type SubModel<S extends SchemaDef, M extends GetModels<S>> = S['models'][M] extends { subModels: readonly (infer N)[] }
  ? N extends GetModels<S>
    ? N | SubModel<S, N>
    : never
  : never

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never

/** The fields sub models add. Present only on rows of that sub model that the user may read as such. */
export type SubFields<S extends SchemaDef, M extends GetModels<S>> = [SubModel<S, M>] extends [never]
  ? unknown
  : Partial<UnionToIntersection<SubModel<S, M> extends infer N ? (N extends GetModels<S> ? Pick<ModelRow<S, N>, OwnField<S, N>> : never) : never>>

/** What reading a model yields: its row, plus the fields of sub models where they apply. */
export type FullRow<S extends SchemaDef, M extends GetModels<S>> = ModelRow<S, M> & SubFields<S, M>

export type Select<S extends SchemaDef, M extends GetModels<S>> = { [K in keyof FullRow<S, M>]?: true }

/** Row type for a selection: selected fields plus id fields. */
export type SelectedRow<S extends SchemaDef, M extends GetModels<S>, Sel> = [Sel] extends [undefined]
  ? FullRow<S, M>
  : Pick<FullRow<S, M>, (keyof Sel & keyof FullRow<S, M>) | IdField<S, M>>

/** The part of a selected row that the model's own table holds. */
export type RootRow<S extends SchemaDef, M extends GetModels<S>, Sel> = Pick<
  ModelRow<S, M>,
  Extract<keyof SelectedRow<S, M, Sel>, OwnField<S, M>> | IdField<S, M>
>

/** Small filter on the model's own columns, AND-ed with the policy. */
export type Where<S extends SchemaDef, M extends GetModels<S>> = {
  [K in ReadableField<S, M>]?: WhereValue<FieldType<S, Fields<S, M>[K]>>
}

type Plain<T> = T extends Date ? Date | string : T extends bigint ? bigint | string : T
type WhereValue<T> = Plain<T> | { equals: Plain<T> } | { in: Exclude<Plain<T>, null>[] }
