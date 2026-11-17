import type { Expression } from '@zenstackhq/schema';
/**
 * Evaluates a policy expression in plain JavaScript, exactly like ZenStack's
 * own `ExpressionEvaluator`. ZenStack uses it for collection predicates on
 * `auth()` that do not reference the row (`auth().roles?[name == 'admin']`).
 *
 * The semantics are JavaScript's, not SQL's (`!null` is `true`, `==` is
 * `===`), so this must stay a faithful copy rather than share code with the
 * SQL folding in bind.ts.
 */
export type JsContext = {
    auth: unknown;
    thisValue?: unknown;
    bindings?: Record<string, unknown>;
    model: string;
    operation: string;
};
export declare function evaluateJs(expr: Expression, ctx: JsContext): unknown;
//# sourceMappingURL=js-eval.d.ts.map