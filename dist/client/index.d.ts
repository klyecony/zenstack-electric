import type { GetModels, SchemaDef } from '@zenstackhq/schema';
import { type ShapePartInfo } from '../core/parts.js';
import type { RootRow, Select, SelectedRow, Where } from './types.js';
export type { PartKind, ShapePartInfo } from '../core/parts.js';
export type { FullRow, IdField, ModelRow, OwnField, ReadableField, RootRow, Select, SelectedRow, SubFields, SubModel, Where } from './types.js';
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
    /** Runs on every row after renaming: turns list fields that are NULL in the database into `[]`, like ZenStack. */
    transformer: (row: any) => any;
    headers?: Record<string, string | (() => string | Promise<string>)>;
    fetchClient?: typeof fetch;
    /** type carrier only, never set */
    readonly __row?: Row;
};
/** Query parameters understood by the shape route. */
export type ShapeParams = {
    model: string;
    part?: string;
    select?: string;
    filter?: string;
};
/** One shape of a model: what it holds, and the options to open it with. */
export type ShapePart<Row = Record<string, unknown>> = ShapePartInfo & {
    options: ZenShapeOptions<Row>;
};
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
    readonly __merged?: Merged;
};
export type ElectricClient<S extends SchemaDef> = {
    /** The schema the client was created with. */
    readonly schema: S;
    /** The client's options, with the URL made absolute. Adapters use them to reach the same server the same way. */
    readonly options: ElectricClientOptions & {
        url: string;
    };
    /**
     * The shapes to open for a model, always as a list.
     *
     * ```ts
     * const [tasks] = electric.shapeOptions('Task')
     * new ShapeStream(tasks.options)
     * ```
     */
    shapeOptions<M extends GetModels<S>, Sel extends Select<S, M> | undefined = undefined>(model: M, args?: ShapeOptionsArgs<S, M, Sel>): ShapeParts<RootRow<S, M, Sel>, SelectedRow<S, M, Sel>>;
};
/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export declare function createElectricClient<S extends SchemaDef>(schema: S, options?: ElectricClientOptions): ElectricClient<S>;
/**
 * Joins the rows of all parts of a model on the id.
 * `rows[i]` are the current rows of `parts[i]`.
 *
 * - Inherited and protected fields are `null` where the user may not read them.
 * - Fields of a sub model are left out on rows that are not of that sub model,
 *   or that the user may not read as one.
 */
export declare function mergeShapeRows<Merged>(parts: ShapeParts<unknown, Merged>, rows: readonly (readonly Record<string, unknown>[])[]): Merged[];
//# sourceMappingURL=index.d.ts.map