import type { GetModels, SchemaDef } from '@zenstackhq/schema';
import type { Select, SelectedRow, Where } from './types.js';
export type { IdField, ModelRow, ReadableField, Select, SelectedRow, Where } from './types.js';
export type ElectricClientOptions = {
    /** URL of the shape route. Relative URLs are resolved against the page. Default: `/api/electric`. */
    url?: string;
    /** Extra headers for every shape request (e.g. auth for non-cookie setups). */
    headers?: Record<string, string | (() => string | Promise<string>)>;
    /** Custom fetch, passed through to Electric's ShapeStream. */
    fetchClient?: typeof fetch;
};
export type ShapeOptionsArgs<S extends SchemaDef, M extends GetModels<S>, Sel extends Select<S, M> | undefined> = {
    /** Fields to sync; id fields are always included. Default: every readable field. */
    select?: Sel;
    /** Narrows the shape; can only ever show less than the policy allows. */
    where?: Where<S, M>;
};
/**
 * Options for `new ShapeStream(...)` from `@electric-sql/client`, and for any
 * wrapper that accepts them (e.g. TanStack DB's `electricCollectionOptions`).
 * Structurally compatible with `ShapeStreamOptions<Row>`.
 */
export type ZenShapeOptions<Row> = {
    url: string;
    params: ShapeParams;
    columnMapper: {
        decode: (column: string) => string;
        encode: (field: string) => string;
    };
    parser: Record<string, (value: string) => any>;
    headers?: Record<string, string | (() => string | Promise<string>)>;
    fetchClient?: typeof fetch;
    /** type carrier only, never set */
    readonly __row?: Row;
};
/** Query parameters understood by the shape route. */
export type ShapeParams = {
    model: string;
    select?: string;
    filter?: string;
};
export type ElectricClient<S extends SchemaDef> = {
    shapeOptions<M extends GetModels<S>, Sel extends Select<S, M> | undefined = undefined>(model: M, args?: ShapeOptionsArgs<S, M, Sel>): ZenShapeOptions<SelectedRow<S, M, Sel>>;
};
/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export declare function createElectricClient<S extends SchemaDef>(schema: S, options?: ElectricClientOptions): ElectricClient<S>;
//# sourceMappingURL=index.d.ts.map