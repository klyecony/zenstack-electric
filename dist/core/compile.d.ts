import type { Expression, SchemaDef } from '@zenstackhq/schema';
import { type ColumnPath } from './schema-info.js';
/**
 * Phase 1: ZenStack policy expressions -> an intermediate form that no longer
 * depends on the schema AST, but still has `auth()` as a placeholder.
 */
export type CmpOp = '==' | '!=' | '<' | '<=' | '>' | '>=';
export type Operand = {
    k: 'column';
    path: ColumnPath;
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
} | {
    k: 'cmp';
    op: CmpOp;
    left: Operand;
    right: Operand;
} | {
    k: 'in';
    left: Operand;
    items: Operand[];
};
export type CompiledPolicy = {
    allows: Cond[];
    denies: Cond[];
};
/** Model-level `@@allow` / `@@deny` rules that apply to reading. */
export declare function readRules(schema: SchemaDef, model: string): {
    kind: 'allow' | 'deny';
    condition: Expression;
}[];
export declare function compileModelPolicy(schema: SchemaDef, model: string): CompiledPolicy;
export declare function compileCondition(schema: SchemaDef, model: string, expr: Expression): Cond;
//# sourceMappingURL=compile.d.ts.map