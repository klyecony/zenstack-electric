import { compareValues } from './bind.js';
import { UnsupportedPolicyError } from './errors.js';
import { columnInfo, requireField, requireModel, resolveChain, resolvePath, resolveRelation } from './schema-info.js';
/**
 * Phase 1: ZenStack policy expressions -> `Cond` (see ir.ts).
 *
 * Everything that can be decided from the schema alone is decided here, so an
 * unsupported policy is reported at startup and not on the first request.
 */
const CMP_OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);
const QUANT = { '?': 'some', '!': 'all', '^': 'none' };
const OPERATIONS = new Set(['read', 'create', 'update', 'delete']);
const ARRAY_ELEMENT_TYPES = new Set(['String', 'Int', 'Float', 'Boolean', 'BigInt']);
/** Compiles and caches the policies of all models; `check()` makes models depend on each other. */
export class PolicyCompiler {
    schema;
    cache = new Map();
    inProgress = new Set();
    absentAuthFields;
    constructor(schema, options = {}) {
        this.schema = schema;
        this.absentAuthFields = new Set(options.absentAuthFields ?? []);
    }
    /** The compiled rules of `model` for `operation`. Throws `UnsupportedPolicyError`. */
    policy(model, operation = 'read') {
        const key = `${model}:${operation}`;
        const cached = this.cache.get(key);
        if (cached instanceof UnsupportedPolicyError)
            throw cached;
        if (cached)
            return cached;
        if (this.inProgress.has(key)) {
            throw new UnsupportedPolicyError(`check() forms a cycle through "${model}"`);
        }
        this.inProgress.add(key);
        try {
            const policy = this.compile(model, operation);
            this.cache.set(key, policy);
            return policy;
        }
        catch (err) {
            if (err instanceof UnsupportedPolicyError)
                this.cache.set(key, err);
            throw err;
        }
        finally {
            this.inProgress.delete(key);
        }
    }
    compile(model, operation) {
        return this.compileRules(model, operation, rulesFor(this.schema, model, operation));
    }
    /**
     * The read rules on one field (`@allow('read', ..)` / `@deny('read', ..)`).
     * Without an `@allow`, a field is readable unless a `@deny` matches.
     */
    fieldPolicy(model, field) {
        const key = `${model}.${field}:field`;
        const cached = this.cache.get(key);
        if (cached instanceof UnsupportedPolicyError)
            throw cached;
        if (cached)
            return cached;
        try {
            const policy = this.compileRules(model, 'read', fieldRulesFor(this.schema, model, field));
            this.cache.set(key, policy);
            return policy;
        }
        catch (err) {
            if (err instanceof UnsupportedPolicyError)
                this.cache.set(key, err);
            throw err;
        }
    }
    compileRules(model, operation, rules) {
        const allows = [];
        const denies = [];
        for (const rule of rules) {
            const ctx = new Ctx(this, model, model, operation, 'row', 0, new Map());
            (rule.kind === 'allow' ? allows : denies).push(ctx.cond(rule.condition));
        }
        return { allows, denies };
    }
}
function readRule(attr, allowName, operation, where) {
    const ops = attr.args?.[0]?.value;
    const condition = attr.args?.[1]?.value;
    if (!ops || ops.kind !== 'literal' || typeof ops.value !== 'string' || !condition) {
        throw new UnsupportedPolicyError(`cannot read ${attr.name} on ${where}`);
    }
    const list = ops.value.split(',').map((s) => s.trim());
    if (!list.includes(operation) && !list.includes('all'))
        return undefined;
    return { kind: attr.name === allowName ? 'allow' : 'deny', condition };
}
/** Field-level `@allow` / `@deny` rules for reading `model.field`. */
export function fieldRulesFor(schema, model, field) {
    const attrs = requireField(schema, model, field).attributes ?? [];
    return attrs
        .filter((attr) => attr.name === '@allow' || attr.name === '@deny')
        .map((attr) => readRule(attr, '@allow', 'read', `field "${model}.${field}"`))
        .filter((rule) => !!rule);
}
/** Model-level `@@allow` / `@@deny` rules that apply to `operation`. */
export function rulesFor(schema, model, operation) {
    const attrs = requireModel(schema, model).attributes ?? [];
    return attrs
        .filter((attr) => attr.name === '@@allow' || attr.name === '@@deny')
        .map((attr) => readRule(attr, '@@allow', operation, `model "${model}"`))
        .filter((rule) => !!rule);
}
class Ctx {
    compiler;
    root;
    model;
    operation;
    scope;
    depth;
    bindings;
    constructor(compiler, 
    /** model the policy belongs to; what `this` refers to */
    root, 
    /** model whose fields plain field references resolve to */
    model, operation, 
    /** `row`: fields are columns. `item`: fields are values of an auth collection item. */
    scope, 
    /** number of relation collection predicates entered */
    depth, bindings) {
        this.compiler = compiler;
        this.root = root;
        this.model = model;
        this.operation = operation;
        this.scope = scope;
        this.depth = depth;
        this.bindings = bindings;
    }
    get schema() {
        return this.compiler.schema;
    }
    // -------------------------------------------------------------------------
    // conditions
    cond(expr) {
        switch (expr.kind) {
            case 'literal':
                if (typeof expr.value === 'boolean')
                    return { k: 'const', value: expr.value };
                throw new UnsupportedPolicyError(`non-boolean literal used as condition: ${JSON.stringify(expr.value)}`);
            case 'unary': {
                const item = this.cond(expr.operand);
                return item.k === 'const' ? { k: 'const', value: !item.value } : { k: 'not', item };
            }
            case 'binary':
                return this.binary(expr);
            case 'field':
            case 'member':
            case 'this':
            case 'binding': {
                const operand = this.operand(expr);
                if (operand.k === 'column' && operand.path.type !== 'Boolean') {
                    throw new UnsupportedPolicyError(`field "${operand.path.field}" is not boolean and cannot be used as a condition`);
                }
                return { k: 'truth', operand };
            }
            case 'call':
                return this.callCond(expr);
            default:
                throw new UnsupportedPolicyError(`expression "${expr.kind}" is not supported as a condition`);
        }
    }
    binary(expr) {
        const { left, op, right } = expr;
        if (op === '&&')
            return this.junction('and', left, right);
        if (op === '||')
            return this.junction('or', left, right);
        if (op === '?' || op === '!' || op === '^')
            return this.collection(expr);
        if (op === 'in')
            return this.inList(left, right);
        if (!CMP_OPS.has(op))
            throw new UnsupportedPolicyError(`operator "${op}" is not supported`);
        if (isAuthCall(left) || isAuthCall(right))
            return this.authCompare(left, op, right);
        const l = this.operand(left);
        const r = this.operand(right);
        this.checkComparison(l, op, r);
        // known on both sides (an absent auth() field against null): decided now
        const known = constantValue(l) !== undefined && constantValue(r) !== undefined;
        const value = known ? compareValues(constantValue(l), op, constantValue(r)) : null;
        if (typeof value === 'boolean')
            return { k: 'const', value };
        return { k: 'cmp', op: op, left: l, right: r };
    }
    /**
     * `a && b`, `a || b`. A side that decides it alone (false for &&, true for
     * ||, e.g. from an absent auth() field) leaves the other side out, which then
     * need not be translatable.
     */
    junction(k, left, right) {
        const decisive = k === 'or';
        const decides = (cond) => cond.k === 'const' && cond.value === decisive;
        let l;
        try {
            l = this.cond(left);
        }
        catch (err) {
            if (!(err instanceof UnsupportedPolicyError))
                throw err;
            const r = this.cond(right);
            if (decides(r))
                return r;
            throw err;
        }
        if (decides(l))
            return l;
        const r = this.cond(right);
        if (decides(r))
            return r;
        return { k, items: [l, r] };
    }
    checkComparison(l, op, r) {
        const ordering = op !== '==' && op !== '!=';
        for (const side of [l, r]) {
            if (ordering && side.k === 'column' && side.path.enumValues) {
                throw new UnsupportedPolicyError(`ordering comparison ("${op}") on enum field "${side.path.field}" is not supported`);
            }
            if (side.k === 'column' && side.path.array) {
                throw new UnsupportedPolicyError(`list field "${side.path.field}" cannot be compared directly; use has(), hasSome(), hasEvery()`);
            }
        }
        if (l.k === 'column' && r.k === 'column') {
            const [a, b] = [l.path, r.path];
            if (a.hops.length === 0 && b.hops.length === 0)
                return;
            // one plain column against a column one relation away: emitted as a row-value IN
            const [near, far] = a.hops.length === 0 ? [a, b] : [b, a];
            const ok = near.hops.length === 0 && far.hops.length === 1 && !ordering && !near.enumValues && !far.enumValues;
            if (!ok) {
                throw new UnsupportedPolicyError('comparing two fields across relations is only supported as == or != between a field of the model and a field one relation away');
            }
        }
    }
    /** `auth() == null`, `auth() == owner`, `auth() == this` – ZenStack compares by id fields. */
    authCompare(left, op, right) {
        if (op !== '==' && op !== '!=')
            throw new UnsupportedPolicyError(`operator "${op}" cannot be used with auth()`);
        const other = isAuthCall(left) ? right : left;
        if (other.kind === 'null') {
            return { k: 'cmp', op, left: { k: 'auth', members: [] }, right: { k: 'null' } };
        }
        const authModel = this.schema.authType;
        if (!authModel || !this.schema.models[authModel]) {
            throw new UnsupportedPolicyError('comparing with auth() needs the auth type to be a model');
        }
        const parts = requireModel(this.schema, authModel).idFields.map((id) => {
            const target = this.operand(appendMember(other, id));
            const cond = { k: 'cmp', op: '==', left: { k: 'auth', members: [id] }, right: target };
            return cond;
        });
        const all = parts.length === 1 ? parts[0] : { k: 'and', items: parts };
        return op === '==' ? all : { k: 'not', item: all };
    }
    inList(left, right) {
        const l = this.operand(left);
        if (right.kind === 'array') {
            return { k: 'in', left: l, items: right.items.map((item) => this.valueOperand(item, '"in" list item')) };
        }
        const array = this.operand(right);
        if (array.k === 'column')
            this.requireList(array.path, 'the right side of "in"');
        if (l.k === 'column' && array.k === 'column' && (l.path.hops.length > 0 || array.path.hops.length > 0)) {
            throw new UnsupportedPolicyError('"in" between two fields is only supported within one model');
        }
        return { k: 'inArray', left: l, array };
    }
    callCond(expr) {
        const args = expr.args ?? [];
        switch (expr.function) {
            case 'contains':
            case 'startsWith':
            case 'endsWith': {
                const [field, search, flag] = args;
                if (!field || !search)
                    throw new UnsupportedPolicyError(`${expr.function}() needs a field and a search value`);
                const fieldOp = this.operand(field);
                if (fieldOp.k === 'column' && fieldOp.path.array) {
                    throw new UnsupportedPolicyError(`${expr.function}() cannot be used on list field "${fieldOp.path.field}"`);
                }
                return {
                    k: 'like',
                    field: fieldOp,
                    search: this.valueOperand(search, `the search value of ${expr.function}()`),
                    match: expr.function,
                    insensitive: flag ? literalBoolean(flag, `${expr.function}() case flag`) : false,
                };
            }
            case 'has':
            case 'hasSome':
            case 'hasEvery': {
                const [field, arg] = args;
                if (!field || !arg)
                    throw new UnsupportedPolicyError(`${expr.function}() needs a field and a value`);
                const fieldOp = this.listField(field, expr.function);
                if (expr.function !== 'has' && arg.kind === 'array') {
                    return { k: 'arrayFn', fn: expr.function, field: fieldOp, arg: arg.items.map((i) => this.valueOperand(i, 'list item')) };
                }
                return { k: 'arrayFn', fn: expr.function, field: fieldOp, arg: this.valueOperand(arg, `the argument of ${expr.function}()`) };
            }
            case 'isEmpty': {
                const [field] = args;
                if (!field)
                    throw new UnsupportedPolicyError('isEmpty() needs a field');
                return { k: 'isEmpty', field: this.listField(field, 'isEmpty') };
            }
            case 'check':
                return this.check(args);
            default:
                throw new UnsupportedPolicyError(unsupportedFunction(expr.function));
        }
    }
    listField(expr, fn) {
        const operand = this.operand(expr);
        if (operand.k !== 'column')
            throw new UnsupportedPolicyError(`${fn}() needs a list field of the model`);
        this.requireList(operand.path, `${fn}()`);
        return operand;
    }
    requireList(column, where) {
        if (!column.array)
            throw new UnsupportedPolicyError(`${where} needs a list field, "${column.field}" is not one`);
        if (!ARRAY_ELEMENT_TYPES.has(column.type)) {
            throw new UnsupportedPolicyError(`list field "${column.field}" of type ${column.type}[] is not supported in policies yet`);
        }
    }
    /** `check(relation)` / `check(relation, 'update')` */
    check(args) {
        if (this.scope !== 'row')
            throw new UnsupportedPolicyError('check() cannot be used inside a collection predicate on auth()');
        const [relation, opArg] = args;
        if (!relation || relation.kind !== 'field')
            throw new UnsupportedPolicyError('check() needs a relation field');
        let operation = this.operation;
        if (opArg) {
            if (opArg.kind !== 'literal' || typeof opArg.value !== 'string' || !OPERATIONS.has(opArg.value)) {
                throw new UnsupportedPolicyError('the operation of check() must be "create", "read", "update" or "delete"');
            }
            operation = opArg.value;
        }
        const fieldDef = requireField(this.schema, this.model, relation.field);
        if (!fieldDef.relation)
            throw new UnsupportedPolicyError(`check() needs a relation, "${relation.field}" is not one`);
        if (fieldDef.array)
            throw new UnsupportedPolicyError(`check() does not support to-many relation "${relation.field}"`);
        const hops = resolveRelation(this.schema, this.model, relation.field);
        // compile now: reports unsupported target policies and cycles at startup
        try {
            this.compiler.policy(fieldDef.type, operation);
        }
        catch (err) {
            if (err instanceof UnsupportedPolicyError) {
                throw new UnsupportedPolicyError(`check(${relation.field}) needs the ${operation} policy of "${fieldDef.type}": ${err.message}`);
            }
            throw err;
        }
        return { k: 'check', hops, model: fieldDef.type, operation };
    }
    // -------------------------------------------------------------------------
    // collection predicates
    collection(expr) {
        const quant = QUANT[expr.op];
        const left = expr.left;
        // a collection on the auth object (or on an item of one): evaluated against the auth value
        if (isAuthMember(left) || (this.scope === 'item' && !isThisRooted(left))) {
            const receiver = this.operand(left);
            const usesThis = mentionsThis(expr.right);
            assertJsEvaluable(expr.right, usesThis);
            const bindings = new Map(this.bindings);
            if (expr.binding)
                bindings.set(expr.binding, { kind: 'item' });
            const inner = usesThis
                ? new Ctx(this.compiler, this.root, this.model, this.operation, 'item', this.depth, bindings).cond(expr.right)
                : undefined;
            return {
                k: 'authQuant',
                quant,
                receiver,
                ...(expr.binding ? { binding: expr.binding } : {}),
                expr,
                usesThis,
                ...(inner ? { inner } : {}),
                model: this.root,
                operation: this.operation,
            };
        }
        // a relation of the model
        const { base, members } = this.relationRef(left);
        // `a.b.items?[..]`: `a.b` are to-one relations leading to the row that owns the collection
        const via = resolveChain(this.schema, base, members.slice(0, -1));
        if (via.hops.some((hop) => hop.toMany)) {
            throw new UnsupportedPolicyError('a collection predicate cannot be reached through another to-many relation');
        }
        const collectionField = members[members.length - 1];
        const collectionDef = requireField(this.schema, via.model, collectionField);
        if (!collectionDef.relation)
            throw new UnsupportedPolicyError(`"${via.model}.${collectionField}" is not a relation`);
        const hops = resolveRelation(this.schema, via.model, collectionField);
        const depth = this.depth + 1;
        const bindings = new Map(this.bindings);
        if (expr.binding)
            bindings.set(expr.binding, { kind: 'row', depth });
        let inner = new Ctx(this.compiler, this.root, collectionDef.type, this.operation, 'row', depth, bindings).cond(expr.right);
        // `child.x == this.y` at the top level of the predicate becomes part of the join
        const correlate = [];
        if (depth === 1 && quant !== 'all' && via.hops.length === 0 && hops.length === 1) {
            inner = liftCorrelations(inner, correlate);
        }
        if (mentionsOuter(inner)) {
            throw new UnsupportedPolicyError('inside a collection predicate, fields of the outer row ("this.x") are only supported as `field == this.x` ' +
                'joined with && at the top level of a ?[...] or ^[...] on a direct relation');
        }
        return { k: 'quant', quant, via: via.hops, hops, inner, correlate };
    }
    /** The model and relation names a collection predicate's left side refers to. */
    relationRef(expr) {
        if (expr.kind === 'field')
            return { base: this.model, members: [expr.field] };
        if (expr.kind === 'member') {
            const receiver = expr.receiver;
            if (receiver.kind === 'field')
                return { base: this.model, members: [receiver.field, ...expr.members] };
            if (receiver.kind === 'this') {
                if (this.depth > 0)
                    throw new UnsupportedPolicyError('"this.relation?[...]" is not supported inside another collection predicate');
                return { base: this.root, members: [...expr.members] };
            }
            if (receiver.kind === 'binding') {
                this.requireCurrentRow(receiver.name);
                return { base: this.model, members: [...expr.members] };
            }
        }
        throw new UnsupportedPolicyError('the left side of a collection predicate must be a relation');
    }
    requireCurrentRow(name) {
        const binding = this.bindings.get(name);
        if (!binding)
            throw new UnsupportedPolicyError(`unknown binding "${name}"`);
        if (binding.kind !== 'row' || binding.depth !== this.depth) {
            throw new UnsupportedPolicyError(`binding "${name}" refers to an outer collection element, which is not supported`);
        }
    }
    // -------------------------------------------------------------------------
    // operands
    operand(expr) {
        switch (expr.kind) {
            case 'literal':
                return { k: 'literal', value: expr.value };
            case 'null':
                return { k: 'null' };
            case 'field':
                if (this.scope === 'item')
                    return { k: 'item', name: '', members: [expr.field] };
                return { k: 'column', path: resolvePath(this.schema, this.model, [expr.field]) };
            case 'this':
                return this.rootField(requireSingleId(this.schema, this.root));
            case 'binding': {
                const binding = this.bindings.get(expr.name);
                if (binding?.kind === 'item')
                    return { k: 'item', name: expr.name, members: [] };
                this.requireCurrentRow(expr.name);
                return { k: 'column', path: resolvePath(this.schema, this.model, requireSingleId(this.schema, this.model)) };
            }
            case 'member':
                return this.member(expr);
            case 'call':
                if (expr.function === 'auth')
                    return { k: 'auth', members: [] };
                if (expr.function === 'currentModel')
                    return { k: 'literal', value: casing(this.root, expr.args) };
                if (expr.function === 'currentOperation')
                    return { k: 'literal', value: casing(this.operation, expr.args) };
                throw new UnsupportedPolicyError(unsupportedFunction(expr.function));
            default:
                throw new UnsupportedPolicyError(`expression "${expr.kind}" is not supported here`);
        }
    }
    member(expr) {
        const { receiver, members } = expr;
        if (isAuthCall(receiver)) {
            if (this.compiler.absentAuthFields.has(members[0]))
                return { k: 'null' };
            return { k: 'auth', members: [...members] };
        }
        if (receiver.kind === 'this')
            return this.rootField(members);
        if (receiver.kind === 'binding') {
            const binding = this.bindings.get(receiver.name);
            if (binding?.kind === 'item')
                return { k: 'item', name: receiver.name, members: [...members] };
            this.requireCurrentRow(receiver.name);
            return { k: 'column', path: resolvePath(this.schema, this.model, members) };
        }
        if (receiver.kind === 'field') {
            if (this.scope === 'item') {
                throw new UnsupportedPolicyError(`"${receiver.field}.${members.join('.')}" on an item of an auth() collection is not supported; use a binding (auth().items?[i, i.${receiver.field}...])`);
            }
            return { k: 'column', path: resolvePath(this.schema, this.model, [receiver.field, ...members]) };
        }
        if (receiver.kind === 'call' && receiver.function === 'before') {
            throw new UnsupportedPolicyError('before() only exists in post-update rules');
        }
        throw new UnsupportedPolicyError(`unsupported field reference on "${receiver.kind}"`);
    }
    /** A field of the row the policy is evaluated for. Inside a relation predicate it is an outer reference. */
    rootField(members) {
        if (this.depth === 0)
            return { k: 'column', path: resolvePath(this.schema, this.root, members) };
        if (members.length !== 1) {
            throw new UnsupportedPolicyError('inside a collection predicate, "this" can only be followed by a plain field');
        }
        return { k: 'outer', column: columnInfo(this.schema, this.root, members[0]) };
    }
    /** An operand that must not be a column: a literal, `auth()` value or auth item value. */
    valueOperand(expr, what) {
        const operand = this.operand(expr);
        if (operand.k === 'column' || operand.k === 'outer') {
            throw new UnsupportedPolicyError(`${what} must be a literal or come from auth(), not a field`);
        }
        return operand;
    }
}
// ---------------------------------------------------------------------------
// helpers
/** The value of an operand known while compiling; undefined for columns and auth() values. */
function constantValue(operand) {
    if (operand.k === 'null')
        return null;
    if (operand.k === 'literal')
        return operand.value;
    return undefined;
}
function isAuthCall(expr) {
    return expr.kind === 'call' && expr.function === 'auth';
}
function isAuthMember(expr) {
    return expr.kind === 'member' && isAuthCall(expr.receiver);
}
function isThisRooted(expr) {
    return expr.kind === 'member' && expr.receiver.kind === 'this';
}
/** `x` -> `x.member`, like ZenStack's makeOrAppendMember */
function appendMember(expr, member) {
    if (expr.kind === 'member')
        return { kind: 'member', receiver: expr.receiver, members: [...expr.members, member] };
    return { kind: 'member', receiver: expr, members: [member] };
}
function requireSingleId(schema, model) {
    const ids = requireModel(schema, model).idFields;
    if (ids.length !== 1)
        throw new UnsupportedPolicyError(`"${model}" needs a single id field to be used as a value`);
    return [ids[0]];
}
function literalBoolean(expr, what) {
    if (expr.kind !== 'literal' || typeof expr.value !== 'boolean')
        throw new UnsupportedPolicyError(`${what} must be true or false`);
    return expr.value;
}
function casing(value, args) {
    const arg = args?.[0];
    if (!arg)
        return value;
    if (arg.kind !== 'literal' || typeof arg.value !== 'string')
        throw new UnsupportedPolicyError('casing must be a string literal');
    switch (arg.value) {
        case 'original':
            return value;
        case 'upper':
            return value.toUpperCase();
        case 'lower':
            return value.toLowerCase();
        case 'capitalize':
            return value.charAt(0).toUpperCase() + value.slice(1);
        case 'uncapitalize':
            return value.charAt(0).toLowerCase() + value.slice(1);
        default:
            throw new UnsupportedPolicyError(`invalid casing "${arg.value}"`);
    }
}
function unsupportedFunction(name) {
    if (name === 'now') {
        return 'now() cannot be supported: a shape is fixed when it is created, so rows would not leave it as time passes';
    }
    return `function "${name}()" is not supported`;
}
function walk(expr, visit) {
    visit(expr);
    switch (expr.kind) {
        case 'unary':
            walk(expr.operand, visit);
            break;
        case 'binary':
            walk(expr.left, visit);
            walk(expr.right, visit);
            break;
        case 'member':
            walk(expr.receiver, visit);
            break;
        case 'call':
            for (const arg of expr.args ?? [])
                walk(arg, visit);
            break;
        case 'array':
            for (const item of expr.items)
                walk(item, visit);
            break;
    }
}
function mentionsThis(expr) {
    let found = false;
    walk(expr, (e) => {
        if (e.kind === 'this')
            found = true;
    });
    return found;
}
/** A predicate that ZenStack evaluates in plain JS may only call what its evaluator knows. */
function assertJsEvaluable(expr, usesThis) {
    if (usesThis)
        return;
    walk(expr, (e) => {
        if (e.kind === 'call' && !['auth', 'currentModel', 'currentOperation'].includes(e.function)) {
            throw new UnsupportedPolicyError(`function "${e.function}()" cannot be used inside a collection predicate on auth()`);
        }
    });
}
function operandsOf(cond) {
    switch (cond.k) {
        case 'truth':
            return [cond.operand];
        case 'cmp':
            return [cond.left, cond.right];
        case 'in':
            return [cond.left, ...cond.items];
        case 'inArray':
            return [cond.left, cond.array];
        case 'like':
            return [cond.field, cond.search];
        case 'arrayFn':
            return [cond.field, ...(Array.isArray(cond.arg) ? cond.arg : [cond.arg])];
        case 'isEmpty':
            return [cond.field];
        case 'authQuant':
            return [cond.receiver];
        default:
            return [];
    }
}
function childrenOf(cond) {
    switch (cond.k) {
        case 'and':
        case 'or':
            return cond.items;
        case 'not':
            return [cond.item];
        case 'quant':
            return [cond.inner];
        case 'authQuant':
            return cond.inner ? [cond.inner] : [];
        default:
            return [];
    }
}
function mentionsOuter(cond) {
    return operandsOf(cond).some((o) => o.k === 'outer') || childrenOf(cond).some(mentionsOuter);
}
/**
 * Removes `childColumn == this.outerColumn` conjuncts from the top-level AND
 * of a predicate body and records them, so they can be emitted as extra
 * columns of the `IN (SELECT ...)`.
 */
function liftCorrelations(cond, out) {
    const conjuncts = cond.k === 'and' ? flattenAnd(cond) : [cond];
    const rest = [];
    for (const item of conjuncts) {
        if (item.k === 'cmp' && item.op === '==') {
            const pair = item.left.k === 'column' && item.right.k === 'outer'
                ? { child: item.left.path, outer: item.right.column }
                : item.right.k === 'column' && item.left.k === 'outer'
                    ? { child: item.right.path, outer: item.left.column }
                    : undefined;
            const liftable = pair && pair.child.hops.length === 0 && !pair.child.enumValues && !pair.outer.enumValues && !pair.child.array && !pair.outer.array;
            if (pair && liftable) {
                out.push({ child: pair.child, outer: pair.outer });
                continue;
            }
        }
        rest.push(item);
    }
    if (rest.length === 0)
        return { k: 'const', value: true };
    return rest.length === 1 ? rest[0] : { k: 'and', items: rest };
}
function flattenAnd(cond) {
    return cond.k === 'and' ? cond.items.flatMap(flattenAnd) : [cond];
}
//# sourceMappingURL=compile.js.map