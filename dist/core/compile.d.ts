import type { Expression, SchemaDef } from '@zenstackhq/schema';
import type { CompiledPolicy, Operation } from './ir.js';
/** Compiles and caches the policies of all models; `check()` makes models depend on each other. */
export declare class PolicyCompiler {
    readonly schema: SchemaDef;
    private readonly cache;
    private readonly inProgress;
    constructor(schema: SchemaDef);
    /** The compiled rules of `model` for `operation`. Throws `UnsupportedPolicyError`. */
    policy(model: string, operation?: Operation): CompiledPolicy;
    private compile;
}
/** Model-level `@@allow` / `@@deny` rules that apply to `operation`. */
export declare function rulesFor(schema: SchemaDef, model: string, operation: Operation): {
    kind: 'allow' | 'deny';
    condition: Expression;
}[];
//# sourceMappingURL=compile.d.ts.map