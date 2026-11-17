import { columnOf, isColumnField } from './schema-info.js';
/** Database column -> field name for every plain column of a model (`@map` resolved). */
export function columnMap(schema, model) {
    const def = schema.models[model];
    if (!def)
        throw new Error(`Unknown model "${model}"`);
    const map = {};
    for (const field of Object.values(def.fields)) {
        if (isColumnField(field))
            map[columnOf(field)] = field.name;
    }
    return map;
}
//# sourceMappingURL=columns.js.map