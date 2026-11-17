import type { GetModels, SchemaDef } from '@zenstackhq/schema'
import { columnMap } from '../core/columns.js'
import type { Select, SelectedRow, Where } from './types.js'

export type { IdField, ModelRow, ReadableField, Select, SelectedRow, Where } from './types.js'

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
  headers?: Record<string, string | (() => string | Promise<string>)>
  fetchClient?: typeof fetch
  /** type carrier only, never set */
  readonly __row?: Row
}

/** Query parameters understood by the shape route. */
export type ShapeParams = { model: string; select?: string; filter?: string }

export type ElectricClient<S extends SchemaDef> = {
  shapeOptions<M extends GetModels<S>, Sel extends Select<S, M> | undefined = undefined>(
    model: M,
    args?: ShapeOptionsArgs<S, M, Sel>,
  ): ZenShapeOptions<SelectedRow<S, M, Sel>>
}

/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export function createElectricClient<S extends SchemaDef>(schema: S, options: ElectricClientOptions = {}): ElectricClient<S> {
  const url = absolute(options.url ?? '/api/electric')

  return {
    shapeOptions(model, args = {}) {
      const params: ShapeParams = { model }
      if (args.select) {
        const fields = Object.entries(args.select)
          .filter(([, on]) => on)
          .map(([field]) => field)
        params.select = fields.join(',')
      }
      if (args.where && Object.keys(args.where).length > 0) params.filter = JSON.stringify(args.where, bigintJson)

      const mapping = columnMap(schema, model)
      const reverse = Object.fromEntries(Object.entries(mapping).map(([column, field]) => [field, column]))

      return {
        url,
        params,
        columnMapper: {
          decode: (column) => mapping[column] ?? column,
          encode: (field) => reverse[field] ?? field,
        },
        parser: dateParsers,
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.fetchClient ? { fetchClient: options.fetchClient } : {}),
      }
    },
  }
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
