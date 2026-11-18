import { columnMap } from '../core/columns.js';
import { mergeParts, shapeParts, withEmptyLists } from '../core/parts.js';
/**
 * Builds Electric shape options from the ZenStack schema. Rows arrive with
 * field names (not `@map` column names) and parsed values (`Date`, `bigint`,
 * JSON). Which rows and columns a user gets is decided by the server route.
 */
export function createElectricClient(schema, options = {}) {
    const url = absolute(options.url ?? '/api/electric');
    return {
        schema,
        options: { ...options, url },
        shapeOptions(model, args = {}) {
            const select = args.select
                ? Object.entries(args.select)
                    .filter(([, on]) => on)
                    .map(([field]) => field)
                : undefined;
            const filter = args.where && Object.keys(args.where).length > 0 ? JSON.stringify(args.where, bigintJson) : undefined;
            const parts = shapeParts(schema, model, select).map((part, index) => {
                const mapping = columnMap(schema, part.model);
                const reverse = Object.fromEntries(Object.entries(mapping).map(([column, field]) => [field, column]));
                return {
                    ...part,
                    options: {
                        url,
                        params: {
                            model,
                            // the root part is the default, so plain models keep the plain URL
                            ...(index === 0 ? {} : { part: part.name }),
                            ...(select ? { select: select.join(',') } : {}),
                            ...(index === 0 && filter ? { filter } : {}),
                        },
                        columnMapper: {
                            decode: (column) => mapping[column] ?? column,
                            encode: (field) => reverse[field] ?? field,
                        },
                        parser: dateParsers,
                        transformer: (row) => withEmptyLists(part, row),
                        ...(options.headers ? { headers: options.headers } : {}),
                        ...(options.fetchClient ? { fetchClient: options.fetchClient } : {}),
                    },
                };
            });
            return parts;
        },
    };
}
/**
 * Joins the rows of all parts of a model on the id.
 * `rows[i]` are the current rows of `parts[i]`.
 *
 * - Inherited and protected fields are `null` where the user may not read them.
 * - Fields of a sub model are left out on rows that are not of that sub model,
 *   or that the user may not read as one.
 */
export function mergeShapeRows(parts, rows) {
    return mergeParts(parts, rows);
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