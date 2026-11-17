import type { SchemaDef } from '@zenstackhq/schema';
/** Simple filter on the model's own columns: equality, `null`, or `{ in: [...] }`, all AND-ed. */
export type ShapeWhere = Record<string, unknown>;
export type ShapeRequest = {
    /** Fields to sync. Defaults to all readable fields. Id fields are always added. */
    select?: readonly string[];
    /** Narrows the shape further. Always AND-ed with the policy. */
    where?: ShapeWhere;
};
export type ResolvedShape = {
    /** Electric `table` parameter, e.g. `"Project"` or `tasks` */
    table: string;
    /** database column names, id columns included */
    columns: string[];
    /** Electric `where`; undefined means all rows */
    where?: string;
    /** values for `$1`, `$2`, ... in `where` */
    params: string[];
};
export type ModelReport = {
    model: string;
    readable: true;
} | {
    model: string;
    readable: false;
    reason: string;
};
export type ReadAccess = {
    /** One entry per model: can it be synced, and if not, why. */
    readonly report: ModelReport[];
    /** Table, columns and row filter for one user and one shape request. Throws `AccessError`. */
    resolve(model: string, auth: unknown, request?: ShapeRequest): ResolvedShape;
};
/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export declare function createReadAccess(schema: SchemaDef): ReadAccess;
//# sourceMappingURL=read-access.d.ts.map