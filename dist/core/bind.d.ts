import type { PolicyCompiler } from './compile.js';
import { type Bound } from './emit.js';
import type { ColumnPath } from './schema-info.js';
/**
 * A model's policy for one user, as a condition on that model's table:
 * at least one allow rule is TRUE and no deny rule is TRUE.
 */
export declare function modelCondition(compiler: PolicyCompiler, model: string, auth: unknown): Bound;
/**
 * A field's read policy for one user, as a condition on the model's table.
 * Unlike a model, a field without any `@allow` is readable.
 */
export declare function fieldCondition(compiler: PolicyCompiler, model: string, field: string, auth: unknown): Bound;
/** A condition on the column at the end of `path`, as a condition on the table the path starts at. */
export declare function onColumn(path: ColumnPath, leaf: Bound): Bound;
export type { Bound, ElectricWhere, SqlValue } from './emit.js';
export type { Column } from './schema-info.js';
//# sourceMappingURL=bind.d.ts.map