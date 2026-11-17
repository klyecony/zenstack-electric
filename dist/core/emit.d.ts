import type { CmpOp } from './ir.js';
import { type Column, type Hop } from './schema-info.js';
/**
 * Phase 3: a bound condition -> an Electric `where` clause.
 *
 * ZenStack evaluates policies in SQL with three-valued logic (TRUE, FALSE,
 * NULL). A rule passes only when it is TRUE, and a `@@deny` rule blocks only
 * when it is TRUE. To reproduce that exactly, every condition is emitted in
 * one of four modes:
 *
 * - `T`  – rows where the condition is TRUE
 * - `F`  – rows where it is FALSE
 * - `NT` – rows where it is not TRUE (FALSE or NULL)
 * - `NF` – rows where it is not FALSE (TRUE or NULL)
 *
 * Negation swaps modes instead of emitting `NOT`. `NOT` only appears around
 * `IN (SELECT ...)` where "no such row" has to be expressed, and there the
 * subquery is guarded so it cannot yield NULL.
 */
export type Tri = true | false | null;
export type Mode = 'T' | 'F' | 'NT' | 'NF';
export type SqlValue = string | number | boolean | bigint | Date;
/** A condition with all values known. Leaves refer to columns of the table in scope. */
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
}
/** two-valued: TRUE when `item`'s value falls into `is` */
 | {
    k: 'test';
    item: Bound;
    is: Mode;
} | {
    k: 'cmp';
    col: Column;
    op: CmpOp;
    value: SqlValue;
} | {
    k: 'cmpcols';
    left: Column;
    op: CmpOp;
    right: Column;
}
/** two-valued: the column is not NULL */
 | {
    k: 'notnull';
    col: Column;
} | {
    k: 'in';
    col: Column;
    values: SqlValue[];
} | {
    k: 'like';
    col: Column;
    pattern: string;
    insensitive: boolean;
}
/** `col @> ARRAY[...]` (contains all) or `col && ARRAY[...]` (overlaps) */
 | {
    k: 'array';
    col: Column;
    op: '@>' | '&&';
    values: SqlValue[];
}
/** `value = ANY(col)` */
 | {
    k: 'anyEq';
    value: SqlValue;
    col: Column;
}
/** `left = ANY(array)`, both columns of the same row */
 | {
    k: 'anyEqCols';
    left: Column;
    array: Column;
}
/** two-valued: the list column holds at least one element */
 | {
    k: 'nonEmpty';
    col: Column;
}
/** `inner` evaluated on the row a to-one relation points to; NULL when there is none */
 | {
    k: 'rel';
    hop: Hop;
    inner: Bound;
}
/** two-valued: a row reachable through `hops` satisfies `inner` */
 | {
    k: 'exists';
    hops: Hop[];
    inner: Bound;
    correlate: {
        child: Column;
        outer: Column;
    }[];
}
/** `local == remote` where `remote` is a column of the row `hop` points to; NULL when missing or NULL */
 | {
    k: 'tuple';
    hop: Hop;
    local: Column;
    remote: Column;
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
export declare function and(items: Bound[]): Bound;
export declare function or(items: Bound[]): Bound;
export declare function not(item: Bound): Bound;
/** Two-valued test of a condition's value. */
export declare function test(item: Bound, is: Mode): Bound;
export declare function constIn(value: Tri, mode: Mode): boolean;
/** Emits `condition` as the rows where it is TRUE. */
export declare function toWhere(condition: Bound): ElectricWhere;
//# sourceMappingURL=emit.d.ts.map