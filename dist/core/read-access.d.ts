import type { SchemaDef } from '@zenstackhq/schema';
import { type CompilerOptions } from './compile.js';
import { type ShapePartInfo } from './parts.js';
/** Simple filter on the model's fields: equality, `null`, or `{ in: [...] }`, all AND-ed. */
export type ShapeWhere = Record<string, unknown>;
export type ShapeRequest = {
    /**
     * Which part of the model to read (see `shapeParts`). Defaults to the root
     * part: the model's own table.
     */
    part?: string;
    /** Fields to sync. Defaults to all readable fields. Id fields are always added. */
    select?: readonly string[];
    /** Narrows the root part further. Always AND-ed with the policy. */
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
export type ReadAccessOptions = CompilerOptions;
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
    /** The shapes a model is read as. Needs no user: it only depends on the schema. */
    parts(model: string, select?: readonly string[]): ShapePartInfo[];
    /** Table, columns and row filter for one user and one part of a model. Throws `AccessError`. */
    resolve(model: string, auth: unknown, request?: ShapeRequest): ResolvedShape;
};
/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export declare function createReadAccess(schema: SchemaDef, options?: ReadAccessOptions): ReadAccess;
//# sourceMappingURL=read-access.d.ts.map