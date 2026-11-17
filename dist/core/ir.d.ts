import type { BinaryExpression } from '@zenstackhq/schema';
import type { Column, ColumnPath, Hop } from './schema-info.js';
/**
 * Phase 1 output: policy conditions that no longer depend on the schema AST,
 * but still have `auth()` (and items of collections on `auth()`) as
 * placeholders.
 */
export type CmpOp = '==' | '!=' | '<' | '<=' | '>' | '>=';
export type Operation = 'read' | 'create' | 'update' | 'delete';
export type Quantifier = 'some' | 'all' | 'none';
export type Operand = 
/** a column of the current model, possibly through to-one relations */
{
    k: 'column';
    path: ColumnPath;
}
/** a column of the row the policy is evaluated for, referenced from inside a collection predicate (`this.x`) */
 | {
    k: 'outer';
    column: Column;
} | {
    k: 'literal';
    value: string | number | boolean;
} | {
    k: 'null';
}
/** `auth().a.b` – members empty means `auth()` itself */
 | {
    k: 'auth';
    members: string[];
}
/** a value of the current item of a collection on `auth()`; `name` is the binding, or '' for the innermost item */
 | {
    k: 'item';
    name: string;
    members: string[];
};
export type Cond = {
    k: 'const';
    value: boolean;
} | {
    k: 'and';
    items: Cond[];
} | {
    k: 'or';
    items: Cond[];
} | {
    k: 'not';
    item: Cond;
}
/** a boolean value used as a condition (`published`, or a boolean on an auth item) */
 | {
    k: 'truth';
    operand: Operand;
} | {
    k: 'cmp';
    op: CmpOp;
    left: Operand;
    right: Operand;
}
/** `x in [a, b]` */
 | {
    k: 'in';
    left: Operand;
    items: Operand[];
}
/** `x in arrayField`, `x in auth().list` */
 | {
    k: 'inArray';
    left: Operand;
    array: Operand;
} | {
    k: 'like';
    field: Operand;
    search: Operand;
    match: 'contains' | 'startsWith' | 'endsWith';
    insensitive: boolean;
} | {
    k: 'arrayFn';
    fn: 'has' | 'hasSome' | 'hasEvery';
    field: Operand;
    arg: Operand | Operand[];
} | {
    k: 'isEmpty';
    field: Operand;
}
/** collection predicate on a relation: `rel?[..]`, `rel![..]`, `rel^[..]` */
 | {
    k: 'quant';
    quant: Quantifier;
    /**
     * To-one relations leading to the row that owns the collection
     * (`org` in `org.members?[..]`). Without that row the predicate is NULL.
     */
    via: Hop[];
    /** the collection itself: one hop, or two through a many-to-many join table */
    hops: Hop[];
    inner: Cond;
    /** equalities with the outer row, lifted into the join: `inner.child == outer.parent` */
    correlate: {
        child: Column;
        outer: Column;
    }[];
}
/** collection predicate on `auth()` or on an auth item, evaluated against the auth object */
 | {
    k: 'authQuant';
    quant: Quantifier;
    receiver: Operand;
    binding?: string;
    /** the original expression, for the plain-JS evaluation ZenStack uses when `this` is not involved */
    expr: BinaryExpression;
    usesThis: boolean;
    /** compiled predicate body, with `item` operands; only used when `usesThis` */
    inner?: Cond;
    model: string;
    operation: Operation;
}
/** `check(relation)`: the policy of the related model, for the related row */
 | {
    k: 'check';
    hops: Hop[];
    model: string;
    operation: Operation;
};
export type CompiledPolicy = {
    allows: Cond[];
    denies: Cond[];
};
//# sourceMappingURL=ir.d.ts.map