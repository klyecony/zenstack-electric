import { buildWhere } from './bind.js';
import { PolicyCompiler } from './compile.js';
import { and, not } from './emit.js';
import { AccessError, UnsupportedPolicyError } from './errors.js';
import { columnInfo, columnOf, electricTableName, hasFieldReadPolicy, isColumnField, modelBlocker, tableOf } from './schema-info.js';
/**
 * Compiles the read policies of every model once. Models whose policies use
 * constructs the compiler does not know are reported and refused, never
 * served with a guessed filter.
 */
export function createReadAccess(schema) {
    const compiler = new PolicyCompiler(schema);
    const models = new Map();
    for (const name of Object.keys(schema.models))
        models.set(name, analyze(compiler, name));
    const report = [...models.values()].map((m) => m.blocked ? { model: m.name, readable: false, reason: m.blocked } : { model: m.name, readable: true });
    return {
        report,
        resolve(model, auth, request = {}) {
            const info = models.get(model);
            if (!info)
                throw new AccessError('NOT_FOUND', `Unknown model "${model}"`);
            if (info.blocked || !info.policy) {
                throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced: ${info.blocked}`);
            }
            const fields = selectFields(info, request.select);
            const filter = request.where ? parseWhere(schema, info, request.where) : [];
            let result;
            try {
                result = buildWhere(compiler, info.policy, auth, filter);
            }
            catch (err) {
                if (err instanceof UnsupportedPolicyError) {
                    throw new AccessError('UNSUPPORTED', `Model "${model}" cannot be synced for this user: ${err.message}`);
                }
                throw err;
            }
            if (result.kind === 'none')
                throw new AccessError('DENIED', `No rows of "${model}" are readable for this user`);
            return {
                table: electricTableName(tableOf(schema, model)),
                columns: fields.map((f) => info.columns[f]),
                ...(result.kind === 'where' ? { where: result.where } : {}),
                params: result.kind === 'where' ? result.params : [],
            };
        },
    };
}
function analyze(compiler, name) {
    const schema = compiler.schema;
    const def = schema.models[name];
    const columns = {};
    const readable = new Set();
    const fieldPolicyFields = [];
    const omitted = [];
    for (const field of Object.values(def.fields)) {
        if (!isColumnField(field))
            continue;
        columns[field.name] = columnOf(field);
        if (field.omit)
            omitted.push(field.name);
        else if (hasFieldReadPolicy(field))
            fieldPolicyFields.push(field.name);
        else
            readable.add(field.name);
    }
    const info = {
        name,
        columns,
        readable,
        idFields: [...def.idFields],
        fields: def.fields,
        fieldPolicyFields,
        omitted,
    };
    const blocker = modelBlocker(schema, name);
    if (blocker)
        return { ...info, blocked: blocker };
    const hiddenId = info.idFields.find((id) => !readable.has(id));
    if (hiddenId) {
        return { ...info, blocked: `id field "${hiddenId}" is hidden (@omit or field policy), but Electric needs the primary key` };
    }
    try {
        return { ...info, policy: compiler.policy(name, 'read') };
    }
    catch (err) {
        if (err instanceof UnsupportedPolicyError)
            return { ...info, blocked: err.message };
        throw err;
    }
}
function selectFields(info, select) {
    if (!select) {
        if (info.fieldPolicyFields.length > 0) {
            throw new AccessError('BAD_REQUEST', `"${info.name}" has field-level read policies on ${list(info.fieldPolicyFields)}, which are not supported yet. ` +
                `Pass an explicit select without them.`);
        }
        return [...info.readable];
    }
    const bad = select.filter((f) => !info.readable.has(f));
    if (bad.length > 0)
        throw new AccessError('BAD_REQUEST', `Cannot select ${list(bad)} on "${info.name}": ${reasons(info, bad)}`);
    const all = new Set([...info.idFields, ...select]);
    // keep schema order for stable shapes
    return Object.keys(info.columns).filter((f) => all.has(f));
}
function parseWhere(schema, info, where) {
    if (typeof where !== 'object' || where === null || Array.isArray(where)) {
        throw new AccessError('BAD_REQUEST', 'where must be an object');
    }
    const out = [];
    for (const [field, raw] of Object.entries(where)) {
        if (!info.readable.has(field)) {
            throw new AccessError('BAD_REQUEST', `Cannot filter on "${info.name}.${field}": ${reasons(info, [field])}`);
        }
        const fieldDef = info.fields[field];
        if (fieldDef.array || fieldDef.type === 'Json' || fieldDef.type === 'Bytes' || schema.typeDefs?.[fieldDef.type]) {
            throw new AccessError('BAD_REQUEST', `Filtering on "${info.name}.${field}" (${fieldDef.type}${fieldDef.array ? '[]' : ''}) is not supported`);
        }
        const col = columnInfo(schema, info.name, field);
        const isNull = not({ k: 'notnull', col });
        if (raw === null) {
            out.push(isNull);
        }
        else if (typeof raw === 'object' && !Array.isArray(raw)) {
            const keys = Object.keys(raw);
            if (keys.length === 1 && keys[0] === 'in' && Array.isArray(raw.in)) {
                const values = raw.in.map((v) => checkValue(info.name, fieldDef, v));
                out.push(values.length === 0 ? { k: 'const', value: false } : { k: 'in', col, values });
            }
            else if (keys.length === 1 && keys[0] === 'equals') {
                const v = raw.equals;
                out.push(v === null ? isNull : { k: 'cmp', col, op: '==', value: checkValue(info.name, fieldDef, v) });
            }
            else {
                throw new AccessError('BAD_REQUEST', `Unsupported filter on "${info.name}.${field}": only a value, null, { equals } or { in: [...] }`);
            }
        }
        else {
            out.push({ k: 'cmp', col, op: '==', value: checkValue(info.name, fieldDef, raw) });
        }
    }
    return [and(out)];
}
function checkValue(model, field, value) {
    const fail = () => {
        throw new AccessError('BAD_REQUEST', `Invalid value for "${model}.${field.name}" (${field.type}): ${JSON.stringify(value)}`);
    };
    if (field.array || field.type === 'Json' || field.type === 'Bytes') {
        throw new AccessError('BAD_REQUEST', `Filtering on "${model}.${field.name}" (${field.type}${field.array ? '[]' : ''}) is not supported`);
    }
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
function reasons(info, fields) {
    return fields
        .map((f) => {
        if (info.omitted.includes(f))
            return `"${f}" is @omit`;
        if (info.fieldPolicyFields.includes(f))
            return `"${f}" has a field-level read policy (not supported yet)`;
        if (info.fields[f]?.relation)
            return `"${f}" is a relation`;
        if (info.fields[f])
            return `"${f}" is not a plain column`;
        return `"${f}" does not exist`;
    })
        .join(', ');
}
function list(items) {
    return items.map((i) => `"${i}"`).join(', ');
}
//# sourceMappingURL=read-access.js.map