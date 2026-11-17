import { UnsupportedPolicyError } from './errors.js';
export function evaluateJs(expr, ctx) {
    switch (expr.kind) {
        case 'literal':
            return expr.value;
        case 'null':
            return null;
        case 'array':
            return expr.items.map((item) => evaluateJs(item, ctx));
        case 'field':
            if (ctx.bindings && expr.field in ctx.bindings)
                return ctx.bindings[expr.field];
            return ctx.thisValue?.[expr.field];
        case 'binding':
            if (!ctx.bindings || !(expr.name in ctx.bindings))
                throw new UnsupportedPolicyError(`unresolved binding "${expr.name}"`);
            return ctx.bindings[expr.name];
        case 'member': {
            let value = evaluateJs(expr.receiver, ctx);
            for (const member of expr.members)
                value = value?.[member];
            return value;
        }
        case 'call':
            if (expr.function === 'auth')
                return ctx.auth;
            if (expr.function === 'currentModel')
                return ctx.model;
            if (expr.function === 'currentOperation')
                return ctx.operation;
            throw new UnsupportedPolicyError(`function "${expr.function}()" cannot be used inside a collection predicate on auth()`);
        case 'unary':
            return !evaluateJs(expr.operand, ctx);
        case 'binary':
            return binary(expr, ctx);
        case 'this':
            return ctx.thisValue;
    }
}
function binary(expr, ctx) {
    if (expr.op === '?' || expr.op === '!' || expr.op === '^') {
        const left = evaluateJs(expr.left, ctx);
        if (left === null || left === undefined)
            return null;
        if (!Array.isArray(left))
            throw new UnsupportedPolicyError('a collection predicate on auth() needs an array');
        const test = (item) => evaluateJs(expr.right, {
            ...ctx,
            thisValue: item,
            bindings: expr.binding ? { ...ctx.bindings, [expr.binding]: item } : ctx.bindings,
        });
        if (expr.op === '?')
            return left.some(test);
        if (expr.op === '!')
            return left.every(test);
        return !left.some(test);
    }
    const left = evaluateJs(expr.left, ctx);
    const right = evaluateJs(expr.right, ctx);
    if (expr.op !== '==' && expr.op !== '!=' && (left === null || right === null))
        return null;
    switch (expr.op) {
        case '==':
            return left === right;
        case '!=':
            return left !== right;
        case '>':
            return left > right;
        case '>=':
            return left >= right;
        case '<':
            return left < right;
        case '<=':
            return left <= right;
        case '&&':
            return left && right;
        case '||':
            return left || right;
        case 'in': {
            const list = right ?? [];
            if (!Array.isArray(list))
                throw new UnsupportedPolicyError('"in" needs an array on the right');
            return list.includes(left);
        }
    }
}
//# sourceMappingURL=js-eval.js.map