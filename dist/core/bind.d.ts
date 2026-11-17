import type { CmpOp, CompiledPolicy, Cond } from './compile.js';
import { type ColumnPath } from './schema-info.js';
/**
 * Phase 2: insert the user's `auth()` values, fold everything that is now
 * known, and emit an Electric `where` clause with positional params.
 *
 * ZenStack evaluates policies in SQL with three-valued logic (TRUE, FALSE,
 * NULL), and treats a rule as passing only when it is TRUE. `@@deny` rules
 * block only when they are TRUE (`coalesce(deny, false) = false`). To match
 * this exactly without relying on `NOT` over subqueries, every condition is
 * emitted in one of four modes:
 *
 * - `T`  – rows where the condition is TRUE
 * - `F`  – rows where it is FALSE
 * - `NT` – rows where it is not TRUE (FALSE or NULL)
 * - `NF` – rows where it is not FALSE (TRUE or NULL)
 *
 * Negation just swaps modes, so the emitted SQL never contains `NOT`, and
 * relation hops only ever need `IN (SELECT ...)`, which Electric supports.
 */
type Tri = true | false | null;
export type SqlValue = string | number | boolean | bigint | Date;
/** A condition after binding: only columns and plain values are left. */
export type Bound = {
    k: 'const';
    value: Tri;
} | {
    k: 'and';
    items: Bound[];
} | {
    k: 'or';
    items: Bound[];
} | {
    k: 'not';
    item: Bound;
} | {
    k: 'cmp';
    path: ColumnPath;
    op: CmpOp;
    value: SqlValue;
} | {
    k: 'cmpcols';
    left: ColumnPath;
    op: CmpOp;
    right: ColumnPath;
} | {
    k: 'isnull';
    path: ColumnPath;
    negate: boolean;
} | {
    k: 'in';
    path: ColumnPath;
    values: SqlValue[];
};
export type ElectricWhere = {
    kind: 'all';
} | {
    kind: 'none';
} | {
    kind: 'where';
    where: string;
    params: string[];
};
export declare function bindCond(cond: Cond, auth: unknown): Bound;
export declare function and(items: Bound[]): Bound;
export declare function or(items: Bound[]): Bound;
export declare function not(item: Bound): Bound;
/**
 * Builds the row filter for one user: at least one allow rule is TRUE and no
 * deny rule is TRUE. `extra` (a client filter) is AND-ed on top.
 */
export declare function buildWhere(policy: CompiledPolicy, auth: unknown, extra?: Bound[]): ElectricWhere;
export {};
//# sourceMappingURL=bind.d.ts.map