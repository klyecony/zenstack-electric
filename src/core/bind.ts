import { UnsupportedPolicyError } from './errors.js'
import type { CmpOp, CompiledPolicy, Cond, Operand } from './compile.js'
import { quoteIdent, quoteTable, type ColumnPath } from './schema-info.js'

/**
 * Phase 2: insert the user's `auth()` values, fold everything that is now
 * known, and emit an Electric `where` clause with positional params.
 *
 * ZenStack evaluates policies in SQL with three-valued logic (TRUE, FALSE,
 * NULL), and treats a rule as passing only when it is TRUE. `@@deny` rules
 * block only when they are TRUE (`coalesce(deny, false) = false`). To match
 * this exactly without relying on `NOT` over subqueries, every condition is
 * emitted in one of four modes:
 *
 * - `T`  – rows where the condition is TRUE
 * - `F`  – rows where it is FALSE
 * - `NT` – rows where it is not TRUE (FALSE or NULL)
 * - `NF` – rows where it is not FALSE (TRUE or NULL)
 *
 * Negation just swaps modes, so the emitted SQL never contains `NOT`, and
 * relation hops only ever need `IN (SELECT ...)`, which Electric supports.
 */

type Tri = true | false | null
type Mode = 'T' | 'F' | 'NT' | 'NF'

export type SqlValue = string | number | boolean | bigint | Date

/** A condition after binding: only columns and plain values are left. */
export type Bound =
  | { k: 'const'; value: Tri }
  | { k: 'and'; items: Bound[] }
  | { k: 'or'; items: Bound[] }
  | { k: 'not'; item: Bound }
  | { k: 'cmp'; path: ColumnPath; op: CmpOp; value: SqlValue }
  | { k: 'cmpcols'; left: ColumnPath; op: CmpOp; right: ColumnPath }
  | { k: 'isnull'; path: ColumnPath; negate: boolean }
  | { k: 'in'; path: ColumnPath; values: SqlValue[] }

export type ElectricWhere =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'where'; where: string; params: string[] }

// ---------------------------------------------------------------------------
// binding

export function bindCond(cond: Cond, auth: unknown): Bound {
  switch (cond.k) {
    case 'const':
      return cond
    case 'and':
      return and(cond.items.map((c) => bindCond(c, auth)))
    case 'or':
      return or(cond.items.map((c) => bindCond(c, auth)))
    case 'not':
      return not(bindCond(cond.item, auth))
    case 'cmp':
      return bindCmp(cond.op, cond.left, cond.right, auth)
    case 'in':
      return bindIn(cond.left, cond.items, auth)
  }
}

type Resolved = { k: 'column'; path: ColumnPath } | { k: 'value'; value: SqlValue | null }

function resolve(operand: Operand, auth: unknown): Resolved {
  switch (operand.k) {
    case 'column':
      return operand
    case 'literal':
      return { k: 'value', value: operand.value }
    case 'null':
      return { k: 'value', value: null }
    case 'auth': {
      if (operand.members.length === 0) return { k: 'value', value: auth == null ? null : '[auth]' }
      let current: unknown = auth
      for (const member of operand.members) {
        if (current == null || typeof current !== 'object') return { k: 'value', value: null }
        current = (current as Record<string, unknown>)[member]
      }
      return { k: 'value', value: toSqlValue(current, operand.members) }
    }
  }
}

function toSqlValue(value: unknown, members: string[]): SqlValue | null {
  if (value === undefined || value === null) return null
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value instanceof Date
  ) {
    return value
  }
  // Decimal.js and similar
  if (typeof value === 'object' && typeof (value as { toFixed?: unknown }).toFixed === 'function') {
    return String(value)
  }
  throw new UnsupportedPolicyError(`auth().${members.join('.')} is not a plain value and cannot be compared`)
}

function bindCmp(op: CmpOp, left: Operand, right: Operand, auth: unknown): Bound {
  // `auth() == null` / `auth() != null`
  if (left.k === 'auth' && left.members.length === 0) {
    const isNull = auth == null
    return { k: 'const', value: op === '==' ? isNull : !isNull }
  }

  const l = resolve(left, auth)
  const r = resolve(right, auth)

  if (l.k === 'value' && r.k === 'value') return { k: 'const', value: compareValues(l.value, op, r.value) }

  if (l.k === 'column' && r.k === 'column') return { k: 'cmpcols', left: l.path, op, right: r.path }

  // column vs value; normalize to `column op value`
  const [path, value, normOp] =
    l.k === 'column' ? [l.path, (r as { value: SqlValue | null }).value, op] : [(r as { path: ColumnPath }).path, (l as { value: SqlValue | null }).value, flip(op)]

  if (value === null) {
    // ZenStack: `x == null` -> IS NULL, `x != null` -> IS NOT NULL, other operators -> NULL
    if (normOp === '==') return { k: 'isnull', path, negate: false }
    if (normOp === '!=') return { k: 'isnull', path, negate: true }
    return { k: 'const', value: null }
  }
  return { k: 'cmp', path, op: normOp, value }
}

function bindIn(left: Operand, items: Operand[], auth: unknown): Bound {
  const l = resolve(left, auth)
  const values = items.map((item) => resolve(item, auth)).map((v) => (v.k === 'value' ? v.value : null))
  if (l.k === 'value') {
    if (l.value === null) return { k: 'const', value: false }
    if (values.length === 0) return { k: 'const', value: false }
    if (values.some((v) => v !== null && compareValues(l.value, '==', v) === true)) return { k: 'const', value: true }
    return { k: 'const', value: values.some((v) => v === null) ? null : false }
  }
  if (values.length === 0) return { k: 'const', value: false }
  if (values.some((v) => v === null)) throw new UnsupportedPolicyError('null inside an "in" list is not supported')
  return { k: 'in', path: l.path, values: values as SqlValue[] }
}

/** SQL comparison of two known values, including NULL semantics. */
function compareValues(a: SqlValue | null, op: CmpOp, b: SqlValue | null): Tri {
  if (a === null || b === null) {
    if (op === '==') return a === null && b === null
    if (op === '!=') return !(a === null && b === null)
    return null
  }
  const x = normalize(a)
  const y = normalize(b)
  switch (op) {
    case '==':
      return x === y
    case '!=':
      return x !== y
    case '<':
      return x < y
    case '<=':
      return x <= y
    case '>':
      return x > y
    case '>=':
      return x >= y
  }
}

function normalize(v: SqlValue): string | number | boolean | bigint {
  return v instanceof Date ? v.getTime() : v
}

function flip(op: CmpOp): CmpOp {
  switch (op) {
    case '<':
      return '>'
    case '<=':
      return '>='
    case '>':
      return '<'
    case '>=':
      return '<='
    default:
      return op
  }
}

// ---------------------------------------------------------------------------
// Kleene folding

export function and(items: Bound[]): Bound {
  const out: Bound[] = []
  let sawNull = false
  for (const item of items.flatMap((i) => (i.k === 'and' ? i.items : [i]))) {
    if (item.k === 'const') {
      if (item.value === false) return { k: 'const', value: false }
      if (item.value === null) sawNull = true
      continue
    }
    out.push(item)
  }
  if (sawNull) out.push({ k: 'const', value: null })
  if (out.length === 0) return { k: 'const', value: true }
  if (out.length === 1) return out[0]!
  return { k: 'and', items: out }
}

export function or(items: Bound[]): Bound {
  const out: Bound[] = []
  let sawNull = false
  for (const item of items.flatMap((i) => (i.k === 'or' ? i.items : [i]))) {
    if (item.k === 'const') {
      if (item.value === true) return { k: 'const', value: true }
      if (item.value === null) sawNull = true
      continue
    }
    out.push(item)
  }
  if (sawNull) out.push({ k: 'const', value: null })
  if (out.length === 0) return { k: 'const', value: false }
  if (out.length === 1) return out[0]!
  return { k: 'or', items: out }
}

export function not(item: Bound): Bound {
  if (item.k === 'const') return { k: 'const', value: item.value === null ? null : !item.value }
  if (item.k === 'not') return item.item
  return { k: 'not', item }
}

// ---------------------------------------------------------------------------
// emitting

/** SQL fragment, or a known constant when the subtree folds away. */
type Sql = string | boolean

class Emitter {
  readonly params: string[] = []

  param(value: SqlValue): string {
    if (typeof value === 'boolean') return value ? 'true' : 'false'
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (typeof value === 'bigint') return value.toString()
    this.params.push(value instanceof Date ? value.toISOString() : String(value))
    return `$${this.params.length}`
  }

  emit(b: Bound, mode: Mode): Sql {
    switch (b.k) {
      case 'const':
        return constIn(b.value, mode)
      case 'not':
        return this.emit(b.item, swap(mode))
      case 'and':
        // T/NF of AND: all children must be T/NF; F/NT of AND: any child F/NT
        return mode === 'T' || mode === 'NF'
          ? sqlAnd(b.items.map((i) => this.emit(i, mode)))
          : sqlOr(b.items.map((i) => this.emit(i, mode)))
      case 'or':
        return mode === 'T' || mode === 'NF'
          ? sqlOr(b.items.map((i) => this.emit(i, mode)))
          : sqlAnd(b.items.map((i) => this.emit(i, mode)))
      case 'cmp':
        return this.leaf(b.path, mode, 'NULL', (col, m) => {
          const op = m === 'T' ? b.op : negate(b.op)
          return `${col} ${sqlOp(op)} ${this.param(b.value)}`
        })
      case 'isnull':
        // two-valued: IS NULL is TRUE when the related row is missing
        return this.leaf(b.path, mode, b.negate ? 'FALSE' : 'TRUE', (col, m) => {
          const isNull = (m === 'T') !== b.negate
          return `${col} ${isNull ? 'IS NULL' : 'IS NOT NULL'}`
        }, true)
      case 'in':
        return this.leaf(b.path, mode, 'NULL', (col, m) => {
          if (m === 'T') return `${col} IN (${b.values.map((v) => this.param(v)).join(', ')})`
          return sqlAnd(b.values.map((v) => `${col} <> ${this.param(v)}`)) as string
        })
      case 'cmpcols': {
        const l = quoteIdent(b.left.column)
        const r = quoteIdent(b.right.column)
        const t = `${l} ${sqlOp(b.op)} ${r}`
        const f = `${l} ${sqlOp(negate(b.op))} ${r}`
        const nulls = [b.left, b.right].filter((p) => p.nullable).map((p) => `${quoteIdent(p.column)} IS NULL`)
        switch (mode) {
          case 'T':
            return t
          case 'F':
            return f
          case 'NT':
            return sqlOr([...nulls, f])
          case 'NF':
            return sqlOr([...nulls, t])
        }
      }
    }
  }

  /**
   * Emits a column condition, walking relation hops as `IN (SELECT ...)`.
   *
   * `whenMissing` is the condition's value when a related row (or the column
   * value itself) is absent. `core(col, 'T' | 'F')` renders the two-valued
   * comparison on the final column; NULL columns make it NULL, which only ever
   * appears positively and therefore filters the row out.
   */
  private leaf(
    path: ColumnPath,
    mode: Mode,
    whenMissing: 'NULL' | 'TRUE' | 'FALSE',
    core: (col: string, m: 'T' | 'F') => string,
    twoValued = false,
  ): Sql {
    const includesMissing = modeIncludes(mode, whenMissing)
    // innermost: the comparison on the final column
    const col = quoteIdent(path.column)
    let sql: Sql
    if (twoValued) {
      // IS NULL / IS NOT NULL never yield NULL themselves
      const positive = mode === 'T' || mode === 'NF'
      const valueNullable = path.nullable
      if (!valueNullable) {
        // column can't be NULL: IS NULL is always FALSE
        const isNullValue = whenMissing === 'TRUE' ? false : true // value of the condition when the column has a value
        sql = constIn(isNullValue, mode)
      } else {
        sql = core(col, positive ? 'T' : 'F')
      }
    } else {
      const positive = mode === 'T' || mode === 'F'
      const base = core(col, mode === 'T' || mode === 'NF' ? 'T' : 'F')
      if (positive || !path.nullable) sql = base
      else sql = sqlOr([`${col} IS NULL`, base])
    }

    for (let i = path.hops.length - 1; i >= 0; i--) {
      const hop = path.hops[i]!
      const local = quoteIdent(hop.localColumn)
      if (sql === false) {
        sql = includesMissing && hop.canBeMissing ? this.missing(hop, local) : false
        continue
      }
      if (sql === true && hop.owned) {
        // with referential integrity, a non-null foreign key means the row exists
        sql = !hop.canBeMissing || includesMissing ? true : `${local} IS NOT NULL`
        continue
      }
      const sub = `${local} IN (SELECT ${quoteIdent(hop.remoteColumn)} FROM ${quoteTable(hop.table)}${sql === true ? '' : ` WHERE ${sql}`})`
      if (includesMissing && hop.canBeMissing) {
        const missing = this.missing(hop, local)
        sql = sqlOr([missing, sub])
      } else {
        sql = sub
      }
    }
    return sql
  }

  private missing(hop: ColumnPath['hops'][number], local: string): string {
    if (!hop.owned) {
      throw new UnsupportedPolicyError(
        `relation "${hop.fromModel}.${hop.field}" is held by the other side; rows without a related "${hop.toModel}" cannot be matched yet`,
      )
    }
    return `${local} IS NULL`
  }
}

function modeIncludes(mode: Mode, value: 'NULL' | 'TRUE' | 'FALSE'): boolean {
  switch (mode) {
    case 'T':
      return value === 'TRUE'
    case 'F':
      return value === 'FALSE'
    case 'NT':
      return value !== 'TRUE'
    case 'NF':
      return value !== 'FALSE'
  }
}

function constIn(value: Tri, mode: Mode): boolean {
  switch (mode) {
    case 'T':
      return value === true
    case 'F':
      return value === false
    case 'NT':
      return value !== true
    case 'NF':
      return value !== false
  }
}

function swap(mode: Mode): Mode {
  return ({ T: 'F', F: 'T', NT: 'NF', NF: 'NT' } as const)[mode]
}

function negate(op: CmpOp): CmpOp {
  return ({ '==': '!=', '!=': '==', '<': '>=', '<=': '>', '>': '<=', '>=': '<' } as const)[op]
}

function sqlOp(op: CmpOp): string {
  return op === '==' ? '=' : op === '!=' ? '<>' : op
}

function sqlAnd(parts: Sql[]): Sql {
  if (parts.some((p) => p === false)) return false
  const rest = parts.filter((p): p is string => p !== true)
  if (rest.length === 0) return true
  if (rest.length === 1) return rest[0]!
  return rest.map(paren).join(' AND ')
}

function sqlOr(parts: Sql[]): Sql {
  if (parts.some((p) => p === true)) return true
  const rest = parts.filter((p): p is string => p !== false)
  if (rest.length === 0) return false
  if (rest.length === 1) return rest[0]!
  return `(${rest.map(paren).join(' OR ')})`
}

function paren(sql: string): string {
  return /\s(AND|OR)\s/.test(sql) && !(sql.startsWith('(') && balancedOuter(sql)) ? `(${sql})` : sql
}

/** true if the outer parentheses enclose the whole string */
function balancedOuter(sql: string): boolean {
  let depth = 0
  let inString = false
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (c === '"') inString = !inString
    if (inString) continue
    if (c === '(') depth++
    if (c === ')') depth--
    if (depth === 0 && i < sql.length - 1) return false
  }
  return true
}

/**
 * Builds the row filter for one user: at least one allow rule is TRUE and no
 * deny rule is TRUE. `extra` (a client filter) is AND-ed on top.
 */
export function buildWhere(policy: CompiledPolicy, auth: unknown, extra: Bound[] = []): ElectricWhere {
  const emitter = new Emitter()
  const allow = or(policy.allows.map((c) => bindCond(c, auth)))
  const parts: Sql[] = [emitter.emit(allow, 'T')]
  for (const deny of policy.denies) parts.push(emitter.emit(bindCond(deny, auth), 'NT'))
  // Policy decides first: if nothing is allowed, the client filter is irrelevant.
  const policySql = sqlAnd(parts)
  if (policySql === false) return { kind: 'none' }
  const extraSql = extra.map((b) => emitter.emit(b, 'T'))
  const sql = sqlAnd([policySql, ...extraSql])
  if (sql === false) return { kind: 'none' }
  if (sql === true) return { kind: 'all' }
  return { kind: 'where', where: stripOuter(sql), params: emitter.params }
}

function stripOuter(sql: string): string {
  return sql.startsWith('(') && balancedOuter(sql) ? sql.slice(1, -1) : sql
}
