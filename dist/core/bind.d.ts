import type { PolicyCompiler } from './compile.js';
import { type Bound, type SqlValue, type Tri } from './emit.js';
import type { CmpOp } from './ir.js';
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
/** SQL comparison of two known values, including NULL semantics. */
/** ZenStack's comparison of two known values; NULL for an ordering comparison with null. */
export declare function compareValues(a: SqlValue | null, op: CmpOp, b: SqlValue | null): Tri;
export type { Bound, ElectricWhere, SqlValue } from './emit.js';
export type { Column } from './schema-info.js';
//# sourceMappingURL=bind.d.ts.map