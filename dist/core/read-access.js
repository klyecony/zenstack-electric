import { fieldCondition, modelCondition, onColumn } from './bind.js';
import { PolicyCompiler } from './compile.js';
import { and, not, toWhere } from './emit.js';
import { AccessError, UnsupportedPolicyError } from './errors.js';
import { shapeParts } from './parts.js';
import { ancestors, columnOf, discriminator, electricTableName, hasFieldReadPolicy, isColumnField, modelBlocker, requireField, resolvePath, tableOf, } from './schema-info.js';
/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export function createReadAccess(schema, options = {}) {
    const compiler = new PolicyCompiler(schema, options);
    const blocked = new Map();
    for (const name of Object.keys(schema.models)) {
        const reason = whyBlocked(compiler, name);
        if (reason)
            blocked.set(name, reason);
    }
    // a sub model needs its base models: their tables hold the inherited fields
    for (const name of Object.keys(schema.models)) {
        if (blocked.has(name))
            continue;
        const base = ancestors(schema, name).find((b) => blocked.has(b));
        if (base)
            blocked.set(name, `base model "${base}" cannot be synced: ${blocked.get(base)}`);
    }
    const report = Object.keys(schema.models).map((model) => blocked.has(model) ? { model, readable: false, reason: blocked.get(model) } : { model, readable: true });
    const requireReadable = (model, forModel = model) => {
        const reason = blocked.get(model);
        if (!reason)
            return;
        const subject = model === forModel ? `Model "${model}"` : `Part "${model}" of "${forModel}"`;
        throw new AccessError('UNSUPPORTED', `${subject} cannot be synced: ${reason}`);
    };
    return {
        report,
        parts: (model, select) => shapeParts(schema, model, select),
        resolve(model, auth, request = {}) {
            if (!schema.models[model])
                throw new AccessError('NOT_FOUND', `Unknown model "${model}"`);
            // the policies were compiled with these fields null: a user with one set would get the wrong rows
            for (const field of compiler.absentAuthFields) {
                const value = auth != null && typeof auth === 'object' ? auth[field] : undefined;
                if (value != null) {
                    throw new AccessError('DENIED', `auth().${field} is set, but shapes are read without it (absentAuthFields)`);
                }
            }
            requireReadable(model);
            const parts = shapeParts(schema, model, request.select);
            const part = request.part === undefined ? parts[0] : parts.find((p) => p.name === request.part);
            if (!part)
                throw new AccessError('BAD_REQUEST', `"${model}" has no part "${request.part}" for this select`);
            requireReadable(part.model, model);
            if (request.where && part.kind !== 'root') {
                throw new AccessError('BAD_REQUEST', 'where can only be used on the root part of a model');
            }
            let result;
            try {
                const policy = partCondition(compiler, model, part, auth);
                // the policy decides first: if nothing is allowed, the client filter is irrelevant
                const empty = toWhere(policy).kind === 'none';
                const filter = request.where ? parseWhere(schema, model, request.where) : [];
                result = empty ? { kind: 'none' } : toWhere(and([policy, ...filter]));
            }
            catch (err) {
                if (err instanceof UnsupportedPolicyError) {
                    throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced for this user: ${err.message}`);
                }
                throw err;
            }
            if (result.kind === 'none' && part.kind === 'root') {
                throw new AccessError('DENIED', `No rows of "${model}" are readable for this user`);
            }
            const fields = [...part.key, ...part.fields];
            return {
                table: electricTableName(tableOf(schema, part.model)),
                columns: fields.map((f) => columnOf(requireField(schema, part.model, f))),
                // a joined part without readable rows is an empty shape, not an error: its fields are just missing
                ...(result.kind === 'where' ? { where: result.where } : result.kind === 'none' ? { where: 'false' } : {}),
                params: result.kind === 'where' ? result.params : [],
            };
        },
    };
}
/** The condition on a part's table: the policy of that table's model, plus what makes the part specific. */
function partCondition(compiler, model, part, auth) {
    const schema = compiler.schema;
    const conditions = [modelCondition(compiler, part.model, auth)];
    if (part.kind === 'field')
        conditions.push(fieldCondition(compiler, part.model, part.fields[0], auth));
    // a base table also holds rows of other sub models: keep those of this model
    const chain = [model, ...ancestors(schema, model)];
    const level = chain.indexOf(part.model);
    if (level > 0) {
        const { column, value } = discriminator(schema, part.model, chain[level - 1]);
        conditions.push({ k: 'cmp', col: column, op: '==', value });
    }
    return and(conditions);
}
function whyBlocked(compiler, name) {
    const schema = compiler.schema;
    const def = schema.models[name];
    const blocker = modelBlocker(schema, name);
    if (blocker)
        return blocker;
    const hiddenId = def.idFields.find((id) => {
        const field = def.fields[id];
        return field.omit || hasFieldReadPolicy(field);
    });
    if (hiddenId)
        return `id field "${hiddenId}" is hidden (@omit or field policy), but Electric needs the primary key`;
    try {
        compiler.policy(name, 'read');
        for (const field of Object.values(def.fields)) {
            if (isColumnField(field) && !field.omit && hasFieldReadPolicy(field))
                compiler.fieldPolicy(name, field.name);
        }
    }
    catch (err) {
        if (err instanceof UnsupportedPolicyError)
            return err.message;
        throw err;
    }
    return undefined;
}
function parseWhere(schema, model, where) {
    if (typeof where !== 'object' || where === null || Array.isArray(where)) {
        throw new AccessError('BAD_REQUEST', 'where must be an object');
    }
    const fields = requireFields(schema, model);
    const out = [];
    for (const [field, raw] of Object.entries(where)) {
        const fieldDef = fields[field];
        const reason = !fieldDef
            ? 'it does not exist'
            : fieldDef.relation
                ? 'it is a relation'
                : fieldDef.omit
                    ? 'it is @omit'
                    : hasFieldReadPolicy(fieldDef)
                        ? 'it has a field-level read policy'
                        : fieldDef.computed || fieldDef.type === 'Unsupported'
                            ? 'it is not a plain column'
                            : undefined;
        if (!fieldDef || reason)
            throw new AccessError('BAD_REQUEST', `Cannot filter on "${model}.${field}": ${reason}`);
        if (fieldDef.array || fieldDef.type === 'Json' || fieldDef.type === 'Bytes' || schema.typeDefs?.[fieldDef.type]) {
            throw new AccessError('BAD_REQUEST', `Filtering on "${model}.${field}" (${fieldDef.type}${fieldDef.array ? '[]' : ''}) is not supported`);
        }
        // inherited fields live in a base table and are reached like a relation
        const path = resolvePath(schema, model, [field]);
        const leaf = (bound) => onColumn(path, bound);
        const isNull = not(leaf({ k: 'notnull', col: path }));
        if (raw === null) {
            out.push(isNull);
        }
        else if (typeof raw === 'object' && !Array.isArray(raw)) {
            const keys = Object.keys(raw);
            if (keys.length === 1 && keys[0] === 'in' && Array.isArray(raw.in)) {
                const values = raw.in.map((v) => checkValue(model, fieldDef, v));
                out.push(values.length === 0 ? { k: 'const', value: false } : leaf({ k: 'in', col: path, values }));
            }
            else if (keys.length === 1 && keys[0] === 'equals') {
                const v = raw.equals;
                out.push(v === null ? isNull : leaf({ k: 'cmp', col: path, op: '==', value: checkValue(model, fieldDef, v) }));
            }
            else {
                throw new AccessError('BAD_REQUEST', `Unsupported filter on "${model}.${field}": only a value, null, { equals } or { in: [...] }`);
            }
        }
        else {
            out.push(leaf({ k: 'cmp', col: path, op: '==', value: checkValue(model, fieldDef, raw) }));
        }
    }
    return [and(out)];
}
function requireFields(schema, model) {
    return schema.models[model].fields;
}
function checkValue(model, field, value) {
    const fail = () => {
        throw new AccessError('BAD_REQUEST', `Invalid value for "${model}.${field.name}" (${field.type}): ${JSON.stringify(value)}`);
    };
    switch (field.type) {
        case 'Int':
        case 'Float':
            if (typeof value !== 'number' || !Number.isFinite(value))
                fail();
            return value;
        case 'Boolean':
            if (typeof value !== 'boolean')
                fail();
            return value;
        case 'BigInt':
        case 'Decimal':
            if (typeof value === 'number' && Number.isFinite(value))
                return String(value);
            if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value))
                fail();
            return value;
        case 'DateTime':
            if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
                fail();
            return new Date(value);
        default:
            // String and enums
            if (typeof value !== 'string')
                fail();
            return value;
    }
}
//# sourceMappingURL=read-access.js.map