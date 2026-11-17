import { quoteIdent, quoteTable } from './schema-info.js';
// ---------------------------------------------------------------------------
// Kleene folding, used while binding
export function and(items) {
    const out = [];
    let sawNull = false;
    for (const item of items.flatMap((i) => (i.k === 'and' ? i.items : [i]))) {
        if (item.k === 'const') {
            if (item.value === false)
                return { k: 'const', value: false };
            if (item.value === null)
                sawNull = true;
            continue;
        }
        out.push(item);
    }
    if (sawNull)
        out.push({ k: 'const', value: null });
    if (out.length === 0)
        return { k: 'const', value: true };
    if (out.length === 1)
        return out[0];
    return { k: 'and', items: out };
}
export function or(items) {
    const out = [];
    let sawNull = false;
    for (const item of items.flatMap((i) => (i.k === 'or' ? i.items : [i]))) {
        if (item.k === 'const') {
            if (item.value === true)
                return { k: 'const', value: true };
            if (item.value === null)
                sawNull = true;
            continue;
        }
        out.push(item);
    }
    if (sawNull)
        out.push({ k: 'const', value: null });
    if (out.length === 0)
        return { k: 'const', value: false };
    if (out.length === 1)
        return out[0];
    return { k: 'or', items: out };
}
export function not(item) {
    if (item.k === 'const')
        return { k: 'const', value: item.value === null ? null : !item.value };
    if (item.k === 'not')
        return item.item;
    return { k: 'not', item };
}
/** Two-valued test of a condition's value. */
export function test(item, is) {
    if (item.k === 'const')
        return { k: 'const', value: constIn(item.value, is) };
    return { k: 'test', item, is };
}
export function constIn(value, mode) {
    switch (mode) {
        case 'T':
            return value === true;
        case 'F':
            return value === false;
        case 'NT':
            return value !== true;
        case 'NF':
            return value !== false;
    }
}
/** Placeholder around a value's index until its final `$n` is known. Never part of an identifier. */
const MARK = String.fromCharCode(1);
const MARK_RE = new RegExp(`${MARK}(\\d+)${MARK}`, 'g');
/** Emits `condition` as the rows where it is TRUE. */
export function toWhere(condition) {
    const emitter = new Emitter();
    const sql = emitter.emit(condition, 'T');
    if (sql === false)
        return { kind: 'none' };
    if (sql === true)
        return { kind: 'all' };
    return { kind: 'where', ...emitter.finish(stripOuter(sql)) };
}
class Emitter {
    /**
     * Values are first referenced by a marker and numbered only at the end:
     * a branch that folds away must not leave unused parameters behind.
     */
    values = [];
    param(value) {
        if (typeof value === 'boolean')
            return value ? 'true' : 'false';
        if (typeof value === 'number' && Number.isFinite(value))
            return String(value);
        if (typeof value === 'bigint')
            return value.toString();
        this.values.push(value instanceof Date ? value.toISOString() : String(value));
        return `${MARK}${this.values.length - 1}${MARK}`;
    }
    /** Value compared with `col`; enum member names become their database values. */
    value(col, value) {
        if (col.enumValues && typeof value === 'string')
            return this.param(col.enumValues[value] ?? value);
        return this.param(value);
    }
    /** Replaces the markers left in `sql` with `$1`, `$2`, ... in order of appearance. */
    finish(sql) {
        const params = [];
        const where = sql.replace(MARK_RE, (_match, index) => {
            params.push(this.values[Number(index)]);
            return `$${params.length}`;
        });
        return { where, params };
    }
    emit(b, mode) {
        const positive = mode === 'T' || mode === 'NF';
        switch (b.k) {
            case 'const':
                return constIn(b.value, mode);
            case 'not':
                return this.emit(b.item, swap(mode));
            case 'and':
                // T/NF of AND: every item is T/NF. F/NT of AND: some item is F/NT.
                return positive ? sqlAnd(b.items.map((i) => this.emit(i, mode))) : sqlOr(b.items.map((i) => this.emit(i, mode)));
            case 'or':
                return positive ? sqlOr(b.items.map((i) => this.emit(i, mode))) : sqlAnd(b.items.map((i) => this.emit(i, mode)));
            case 'test':
                return this.emit(b.item, positive ? b.is : complement(b.is));
            case 'cmp': {
                const ref = compareRef(b.col);
                const value = this.value(b.col, b.value);
                return threeValued(mode, nullTests([b.col]), `${ref} ${sqlOp(b.op)} ${value}`, `${ref} ${sqlOp(negate(b.op))} ${value}`);
            }
            case 'cmpcols': {
                const [l, r] = [compareRef(b.left), compareRef(b.right)];
                return threeValued(mode, nullTests([b.left, b.right]), `${l} ${sqlOp(b.op)} ${r}`, `${l} ${sqlOp(negate(b.op))} ${r}`);
            }
            case 'in': {
                const ref = compareRef(b.col);
                const values = b.values.map((v) => this.value(b.col, v));
                const isIn = `${ref} IN (${values.join(', ')})`;
                const notIn = sqlAnd(values.map((v) => `${ref} <> ${v}`));
                return threeValued(mode, nullTests([b.col]), isIn, notIn);
            }
            case 'like': {
                const ref = compareRef(b.col);
                const pattern = this.param(b.pattern);
                const op = b.insensitive ? 'ILIKE' : 'LIKE';
                return threeValued(mode, nullTests([b.col]), `${ref} ${op} ${pattern}`, `${ref} NOT ${op} ${pattern}`);
            }
            case 'array': {
                const expr = `${quoteIdent(b.col.column)} ${b.op} ARRAY[${b.values.map((v) => this.param(v)).join(', ')}]`;
                return threeValued(mode, nullTests([b.col]), expr, `NOT (${expr})`);
            }
            case 'anyEq': {
                const expr = `${this.param(b.value)} = ANY(${quoteIdent(b.col.column)})`;
                return threeValued(mode, nullTests([b.col]), expr, `NOT (${expr})`);
            }
            case 'anyEqCols': {
                const expr = `${quoteIdent(b.left.column)} = ANY(${quoteIdent(b.array.column)})`;
                return threeValued(mode, nullTests([b.left, b.array]), expr, `NOT (${expr})`);
            }
            case 'notnull': {
                if (!b.col.nullable)
                    return positive;
                return `${quoteIdent(b.col.column)} IS ${positive ? 'NOT NULL' : 'NULL'}`;
            }
            case 'nonEmpty':
                // array_ndims is NULL for an empty list and for NULL. A '{}' literal would be shorter, but
                // Electric 1.8 fails on it ("cannot determine type of empty array") once the filter also has a subquery.
                return `array_ndims(${quoteIdent(b.col.column)}) IS ${positive ? 'NOT NULL' : 'NULL'}`;
            case 'rel':
                return this.rel(b.hop, b.inner, mode);
            case 'exists':
                return this.exists(b, positive);
            case 'tuple':
                return this.tuple(b, mode);
        }
    }
    // -------------------------------------------------------------------------
    // relations
    /** `inner` on the related row; the condition is NULL when there is no related row. */
    rel(hop, inner, mode) {
        const onRelated = this.related(hop, this.emit(inner, mode));
        // T and F need an existing related row. NT and NF are also satisfied without one.
        if (mode === 'T' || mode === 'F')
            return onRelated;
        return sqlOr([this.missing(hop), onRelated]);
    }
    /** Rows whose related row exists and satisfies `condition`. */
    related(hop, condition) {
        if (condition === false)
            return false;
        if (condition === true && hop.owned) {
            // with referential integrity, a complete foreign key means the row exists
            return hop.canBeMissing ? sqlAnd(hop.local.map((c) => `${quoteIdent(c)} IS NOT NULL`)) : true;
        }
        return subquery(hop.local, hop.remote, hop, condition === true ? [] : [condition]);
    }
    /** Rows that have no related row. */
    missing(hop) {
        if (hop.owned)
            return hop.canBeMissing ? sqlOr(hop.local.map((c) => `${quoteIdent(c)} IS NULL`)) : false;
        // the other side holds the key: "no row there points to me"
        return this.noneReachable(hop.local, hop.remote, hop, [], hop.localNullable, hop.remoteNullable ? hop.remote : []);
    }
    /** two-valued: some row reachable through `hops` satisfies `inner` */
    exists(b, positive) {
        const condition = this.emit(b.inner, 'T');
        if (condition === false)
            return !positive;
        const first = b.hops[0];
        const lastIndex = b.hops.length - 1;
        // innermost first; when negated, every selected column must be non-NULL so IN stays two-valued
        let where = condition === true ? [] : [condition];
        let sql = '';
        for (let i = lastIndex; i >= 0; i--) {
            const hop = b.hops[i];
            const extra = i === lastIndex ? b.correlate : [];
            const local = [...hop.local, ...(i === 0 ? extra.map((c) => c.outer.column) : [])];
            const remote = [...hop.remote, ...extra.map((c) => c.child.column)];
            const guards = positive ? [] : nonNullGuards(hop, extra);
            sql = subquery(local, remote, hop, [...where, ...guards]);
            where = [sql];
        }
        if (positive)
            return sql;
        const nullable = [
            ...(first.localNullable ? first.local : []),
            ...b.correlate.filter((c) => c.outer.nullable).map((c) => c.outer.column),
        ];
        return sqlOr([...nullable.map((c) => `${quoteIdent(c)} IS NULL`), `NOT (${sql})`]);
    }
    /** Rows for which no row in `hop.table` matches the key. */
    noneReachable(local, remote, hop, where, localNullable, guardColumns) {
        const guards = guardColumns.map((c) => `${quoteIdent(c)} IS NOT NULL`);
        const sql = `NOT (${subquery(local, remote, hop, [...where, ...guards])})`;
        return localNullable ? sqlOr([...local.map((c) => `${quoteIdent(c)} IS NULL`), sql]) : sql;
    }
    /** `local == remote`, where `remote` is a column of the row `hop` points to */
    tuple(b, mode) {
        const { hop, local, remote } = b;
        const localRef = quoteIdent(local.column);
        const remoteRef = quoteIdent(remote.column);
        const keys = [...hop.local, local.column];
        const selected = [...hop.remote, remote.column];
        const equal = subquery(keys, selected, hop, []);
        // guarded variant for use under NOT: no NULL may be selected
        const guards = [...(hop.remoteNullable ? hop.remote : []), ...(remote.nullable ? [remote.column] : [])];
        const notEqual = `NOT (${subquery(keys, selected, hop, guards.map((c) => `${quoteIdent(c)} IS NOT NULL`))})`;
        const localIsNull = local.nullable ? [`${localRef} IS NULL`] : [];
        switch (mode) {
            case 'T':
                return equal;
            case 'F':
                // both values exist and differ
                return sqlAnd([
                    ...(local.nullable ? [`${localRef} IS NOT NULL`] : []),
                    this.related(hop, remote.nullable ? `${remoteRef} IS NOT NULL` : true),
                    notEqual,
                ]);
            case 'NT':
                return sqlOr([...(hop.localNullable ? hop.local.map((c) => `${quoteIdent(c)} IS NULL`) : []), ...localIsNull, notEqual]);
            case 'NF':
                // equal, or one of the two values is missing
                return sqlOr([this.missing(hop), ...localIsNull, this.related(hop, remote.nullable ? `${remoteRef} IS NULL` : false), equal]);
        }
    }
}
// ---------------------------------------------------------------------------
// SQL helpers
function subquery(local, remote, hop, where) {
    // Electric 1.8 orders the selected columns of a subquery by name, but not the left side of the
    // IN, so `(a, b) IN (SELECT z, y ...)` silently compares a with y. Writing the pairs in that
    // order ourselves is correct with and without that behavior.
    const pairs = local.map((l, i) => ({ local: l, remote: remote[i] })).sort((x, y) => compareCodePoints(x.remote, y.remote));
    const left = pairs.length === 1 ? quoteIdent(pairs[0].local) : `(${pairs.map((p) => quoteIdent(p.local)).join(', ')})`;
    const condition = sqlAnd(where);
    const tail = condition === true ? '' : ` WHERE ${condition}`;
    return `${left} IN (SELECT ${pairs.map((p) => quoteIdent(p.remote)).join(', ')} FROM ${quoteTable(hop.table)}${tail})`;
}
/** Orders strings like a byte-wise comparison of their UTF-8 encoding. */
function compareCodePoints(a, b) {
    const x = Array.from(a);
    const y = Array.from(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const diff = x[i].codePointAt(0) - y[i].codePointAt(0);
        if (diff !== 0)
            return diff;
    }
    return x.length - y.length;
}
function nonNullGuards(hop, correlate) {
    return [
        ...(hop.remoteNullable ? hop.remote : []),
        ...correlate.filter((c) => c.child.nullable).map((c) => c.child.column),
    ].map((c) => `${quoteIdent(c)} IS NOT NULL`);
}
/**
 * A comparison that is NULL when one of its inputs is NULL.
 * `whenTrue` / `whenFalse` are the SQL for TRUE and FALSE; a NULL input makes
 * both of them NULL, which filters the row out in the T and F modes.
 */
function threeValued(mode, nulls, whenTrue, whenFalse) {
    switch (mode) {
        case 'T':
            return whenTrue;
        case 'F':
            return whenFalse;
        case 'NT':
            return sqlOr([...nulls, whenFalse]);
        case 'NF':
            return sqlOr([...nulls, whenTrue]);
    }
}
function nullTests(columns) {
    return columns.filter((c) => c.nullable).map((c) => `${quoteIdent(c.column)} IS NULL`);
}
/** Column as used in comparisons: enums are cast to text (Electric rejects them otherwise). */
function compareRef(col) {
    return col.enumValues ? `${quoteIdent(col.column)}::text` : quoteIdent(col.column);
}
function swap(mode) {
    return { T: 'F', F: 'T', NT: 'NF', NF: 'NT' }[mode];
}
function complement(mode) {
    return { T: 'NT', NT: 'T', F: 'NF', NF: 'F' }[mode];
}
function negate(op) {
    return { '==': '!=', '!=': '==', '<': '>=', '<=': '>', '>': '<=', '>=': '<' }[op];
}
function sqlOp(op) {
    return op === '==' ? '=' : op === '!=' ? '<>' : op;
}
function sqlAnd(parts) {
    if (parts.some((p) => p === false))
        return false;
    const rest = parts.filter((p) => p !== true);
    if (rest.length === 0)
        return true;
    if (rest.length === 1)
        return rest[0];
    return rest.map(paren).join(' AND ');
}
function sqlOr(parts) {
    if (parts.some((p) => p === true))
        return true;
    const rest = parts.filter((p) => p !== false);
    if (rest.length === 0)
        return false;
    if (rest.length === 1)
        return rest[0];
    return `(${rest.map(paren).join(' OR ')})`;
}
/** Wraps `sql` in parentheses when it has an AND or OR outside of any parentheses. */
function paren(sql) {
    return hasTopLevelLogic(sql) ? `(${sql})` : sql;
}
function hasTopLevelLogic(sql) {
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < sql.length; i++) {
        const c = sql[i];
        if (c === '"')
            quoted = !quoted;
        if (quoted)
            continue;
        if (c === '(')
            depth++;
        else if (c === ')')
            depth--;
        else if (depth === 0 && c === ' ' && (sql.startsWith(' AND ', i) || sql.startsWith(' OR ', i)))
            return true;
    }
    return false;
}
/** Removes one pair of parentheses that encloses the whole string. */
function stripOuter(sql) {
    if (!sql.startsWith('('))
        return sql;
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < sql.length; i++) {
        const c = sql[i];
        if (c === '"')
            quoted = !quoted;
        if (quoted)
            continue;
        if (c === '(')
            depth++;
        else if (c === ')' && --depth === 0)
            return i === sql.length - 1 ? sql.slice(1, -1) : sql;
    }
    return sql;
}
//# sourceMappingURL=emit.js.map