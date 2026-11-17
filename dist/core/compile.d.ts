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
    /**
     * The read rules on one field (`@allow('read', ..)` / `@deny('read', ..)`).
     * Without an `@allow`, a field is readable unless a `@deny` matches.
     */
    fieldPolicy(model: string, field: string): CompiledPolicy;
    private compileRules;
}
type Rule = {
    kind: 'allow' | 'deny';
    condition: Expression;
};
/** Field-level `@allow` / `@deny` rules for reading `model.field`. */
export declare function fieldRulesFor(schema: SchemaDef, model: string, field: string): Rule[];
/** Model-level `@@allow` / `@@deny` rules that apply to `operation`. */
export declare function rulesFor(schema: SchemaDef, model: string, operation: Operation): Rule[];
export {};
//# sourceMappingURL=compile.d.ts.map