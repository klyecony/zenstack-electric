import { columnMap } from '../core/columns.js';
/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export function createElectricClient(schema, options = {}) {
    const url = absolute(options.url ?? '/api/electric');
    return {
        shapeOptions(model, args = {}) {
            const params = { model };
            if (args.select) {
                const fields = Object.entries(args.select)
                    .filter(([, on]) => on)
                    .map(([field]) => field);
                params.select = fields.join(',');
            }
            if (args.where && Object.keys(args.where).length > 0)
                params.filter = JSON.stringify(args.where, bigintJson);
            const mapping = columnMap(schema, model);
            const reverse = Object.fromEntries(Object.entries(mapping).map(([column, field]) => [field, column]));
            return {
                url,
                params,
                columnMapper: {
                    decode: (column) => mapping[column] ?? column,
                    encode: (field) => reverse[field] ?? field,
                },
                parser: dateParsers,
                ...(options.headers ? { headers: options.headers } : {}),
                ...(options.fetchClient ? { fetchClient: options.fetchClient } : {}),
            };
        },
    };
}
function absolute(url) {
    try {
        return new URL(url).toString();
    }
    catch {
        const base = typeof location !== 'undefined' ? location.href : undefined;
        if (!base)
            throw new Error(`zenstack-electric: "${url}" is relative and there is no page URL to resolve it against`);
        return new URL(url, base).toString();
    }
}
function bigintJson(_key, value) {
    return typeof value === 'bigint' ? value.toString() : value;
}
/**
 * Electric sends timestamps in Postgres text format. ZenStack stores
 * `DateTime` as `timestamp(3)` holding UTC, so values without an offset are
 * read as UTC.
 */
const dateParsers = {
    timestamp: (v) => new Date(isoUtc(v)),
    timestamptz: (v) => new Date(isoOffset(v)),
    date: (v) => new Date(`${v}T00:00:00Z`),
};
function isoUtc(v) {
    return `${v.replace(' ', 'T')}Z`;
}
function isoOffset(v) {
    // "2026-11-17 09:12:00.123+00" -> "2026-11-17T09:12:00.123+00:00"
    return v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
}
//# sourceMappingURL=index.js.map