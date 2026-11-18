import type { GetModels, SchemaDef } from '@zenstackhq/schema'
import { columnMap } from '../core/columns.js'
import { mergeParts, shapeParts, withEmptyLists, type ShapePartInfo } from '../core/parts.js'
import type { RootRow, Select, SelectedRow, Where } from './types.js'

export type { PartKind, ShapePartInfo } from '../core/parts.js'
export type { FullRow, IdField, ModelRow, OwnField, ReadableField, RootRow, Select, SelectedRow, SubFields, SubModel, Where } from './types.js'

export type ElectricClientOptions = {
  /** URL of the shape route. Relative URLs are resolved against the page. Default: `/api/electric`. */
  url?: string
  /** Extra headers for every shape request (e.g. auth for non-cookie setups). */
  headers?: Record<string, string | (() => string | Promise<string>)>
  /** Custom fetch, passed through to Electric's ShapeStream. */
  fetchClient?: typeof fetch
}

export type ShapeOptionsArgs<S extends SchemaDef, M extends GetModels<S>, Sel extends Select<S, M> | undefined> = {
  /** Fields to sync; id fields are always included. Default: every readable field. */
  select?: Sel
  /** Narrows the shape; can only ever show less than the policy allows. */
  where?: Where<S, M>
}

/**
 * Options for `new ShapeStream(...)` from `@electric-sql/client`, and for any
 * wrapper that accepts them (e.g. TanStack DB's `electricCollectionOptions`).
 * Structurally compatible with `ShapeStreamOptions<Row>`.
 */
export type ZenShapeOptions<Row> = {
  url: string
  params: ShapeParams
  columnMapper: { decode: (column: string) => string; encode: (field: string) => string }
  // `any` so the options fit `ShapeStreamOptions<E>` for every row type E,
  // including rows without dates (where Electric's types expect no extensions).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parser: Record<string, (value: string) => any>
  /** Runs on every row after renaming: turns list fields that are NULL in the database into `[]`, like ZenStack. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transformer: (row: any) => any
  headers?: Record<string, string | (() => string | Promise<string>)>
  fetchClient?: typeof fetch
  /** type carrier only, never set */
  readonly __row?: Row
}

/** Query parameters understood by the shape route. */
export type ShapeParams = { model: string; part?: string; select?: string; filter?: string }

/** One shape of a model: what it holds, and the options to open it with. */
export type ShapePart<Row = Record<string, unknown>> = ShapePartInfo & { options: ZenShapeOptions<Row> }

/**
 * The shapes a model is read as. Most models have one. Polymorphic models and
 * models with field-level read policies have more; `mergeShapeRows` joins
 * their rows.
 *
 * The first entry is the model's own table. Its row type covers the fields
 * stored there; fields with a field-level policy arrive in their own part.
 */
export type ShapeParts<Root, Merged> = [ShapePart<Root>, ...ShapePart[]] & {
  /** type carrier only, never set */
  readonly __merged?: Merged
}

export type ElectricClient<S extends SchemaDef> = {
  /** The schema the client was created with. */
  readonly schema: S
  /** The client's options, with the URL made absolute. Adapters use them to reach the same server the same way. */
  readonly options: ElectricClientOptions & { url: string }
  /**
   * The shapes to open for a model, always as a list.
   *
   * ```ts
   * const [tasks] = electric.shapeOptions('Task')
   * new ShapeStream(tasks.options)
   * ```
   */
  shapeOptions<M extends GetModels<S>, Sel extends Select<S, M> | undefined = undefined>(
    model: M,
    args?: ShapeOptionsArgs<S, M, Sel>,
  ): ShapeParts<RootRow<S, M, Sel>, SelectedRow<S, M, Sel>>
}

/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export function createElectricClient<S extends SchemaDef>(schema: S, options: ElectricClientOptions = {}): ElectricClient<S> {
  const url = absolute(options.url ?? '/api/electric')

  return {
    schema,
    options: { ...options, url },
    shapeOptions(model, args = {}) {
      const select = args.select
        ? Object.entries(args.select)
            .filter(([, on]) => on)
            .map(([field]) => field)
        : undefined
      const filter = args.where && Object.keys(args.where).length > 0 ? JSON.stringify(args.where, bigintJson) : undefined

      const parts = shapeParts(schema, model, select).map((part, index): ShapePart => {
        const mapping = columnMap(schema, part.model)
        const reverse = Object.fromEntries(Object.entries(mapping).map(([column, field]) => [field, column]))
        return {
          ...part,
          options: {
            url,
            params: {
              model,
              // the root part is the default, so plain models keep the plain URL
              ...(index === 0 ? {} : { part: part.name }),
              ...(select ? { select: select.join(',') } : {}),
              ...(index === 0 && filter ? { filter } : {}),
            },
            columnMapper: {
              decode: (column) => mapping[column] ?? column,
              encode: (field) => reverse[field] ?? field,
            },
            parser: dateParsers,
            transformer: (row: Record<string, unknown>) => withEmptyLists(part, row),
            ...(options.headers ? { headers: options.headers } : {}),
            ...(options.fetchClient ? { fetchClient: options.fetchClient } : {}),
          },
        }
      })
      return parts as never
    },
  }
}

/**
 * Joins the rows of all parts of a model on the id.
 * `rows[i]` are the current rows of `parts[i]`.
 *
 * - Inherited and protected fields are `null` where the user may not read them.
 * - Fields of a sub model are left out on rows that are not of that sub model,
 *   or that the user may not read as one.
 */
export function mergeShapeRows<Merged>(
  parts: ShapeParts<unknown, Merged>,
  rows: readonly (readonly Record<string, unknown>[])[],
): Merged[] {
  return mergeParts(parts, rows) as Merged[]
}

function absolute(url: string): string {
  try {
    return new URL(url).toString()
  } catch {
    const base = typeof location !== 'undefined' ? location.href : undefined
    if (!base) throw new Error(`zenstack-electric: "${url}" is relative and there is no page URL to resolve it against`)
    return new URL(url, base).toString()
  }
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value
}

/**
 * Electric sends timestamps in Postgres text format. ZenStack stores
 * `DateTime` as `timestamp(3)` holding UTC, so values without an offset are
 * read as UTC.
 */
const dateParsers: Record<string, (value: string) => Date> = {
  timestamp: (v) => new Date(isoUtc(v)),
  timestamptz: (v) => new Date(isoOffset(v)),
  date: (v) => new Date(`${v}T00:00:00Z`),
}

function isoUtc(v: string): string {
  return `${v.replace(' ', 'T')}Z`
}

function isoOffset(v: string): string {
  // "2026-11-17 09:12:00.123+00" -> "2026-11-17T09:12:00.123+00:00"
  return v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
}
