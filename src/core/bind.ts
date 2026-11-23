import type { PolicyCompiler } from './compile.js'
import { and, not, or, test, type Bound, type SqlValue, type Tri } from './emit.js'
import { UnsupportedPolicyError } from './errors.js'
import type { CmpOp, CompiledPolicy, Cond, Operand } from './ir.js'
import { evaluateJs } from './js-eval.js'
import type { Column, ColumnPath, Hop } from './schema-info.js'

/**
 * Phase 2: insert the user's `auth()` values into a compiled policy and fold
 * everything that is now known. What is left only refers to columns.
 */

type Env = {
  auth: unknown
  compiler: PolicyCompiler
  /** innermost item of a collection on auth() that is being iterated */
  item?: unknown
  /** items by binding name */
  named: Record<string, unknown>
}

/**
 * A model's policy for one user, as a condition on that model's table:
 * at least one allow rule is TRUE and no deny rule is TRUE.
 */
export function modelCondition(compiler: PolicyCompiler, model: string, auth: unknown): Bound {
  return policyBound(compiler.policy(model, 'read'), { auth, compiler, named: {} })
}

/**
 * A field's read policy for one user, as a condition on the model's table.
 * Unlike a model, a field without any `@allow` is readable.
 */
export function fieldCondition(compiler: PolicyCompiler, model: string, field: string, auth: unknown): Bound {
  const policy = compiler.fieldPolicy(model, field)
  const env: Env = { auth, compiler, named: {} }
  const allowed: Bound = policy.allows.length === 0 ? { k: 'const', value: true } : or(policy.allows.map((c) => bind(c, env)))
  return and([allowed, ...noDenyMatches(policy, env)])
}

/** A condition on the column at the end of `path`, as a condition on the table the path starts at. */
export function onColumn(path: ColumnPath, leaf: Bound): Bound {
  return through(path.hops, leaf)
}

/** A policy as one condition, with ZenStack's semantics: some allow is TRUE and no deny is TRUE. */
function policyBound(policy: CompiledPolicy, env: Env): Bound {
  return and([or(policy.allows.map((c) => bind(c, env))), ...noDenyMatches(policy, env)])
}

/** A deny rule only blocks when it is TRUE; FALSE and NULL both let the row through. */
function noDenyMatches(policy: CompiledPolicy, env: Env): Bound[] {
  return policy.denies.map((c) => test(bind(c, env), 'NT'))
}

function bind(cond: Cond, env: Env): Bound {
  switch (cond.k) {
    case 'const':
      return cond
    case 'and':
      return and(cond.items.map((c) => bind(c, env)))
    case 'or':
      return or(cond.items.map((c) => bind(c, env)))
    case 'not':
      return not(bind(cond.item, env))
    case 'truth':
      return bindTruth(cond.operand, env)
    case 'cmp':
      return bindCmp(cond.op, cond.left, cond.right, env)
    case 'in':
      return bindIn(cond.left, cond.items, env)
    case 'inArray':
      return bindInArray(cond.left, cond.array, env)
    case 'like':
      return bindLike(cond, env)
    case 'arrayFn':
      return bindArrayFn(cond, env)
    case 'isEmpty': {
      // ZenStack emits `array_length(col, 1) = 0`, which is NULL for an empty list and FALSE otherwise
      const path = columnOperand(cond.field)
      return through(path.hops, and([{ k: 'const', value: null }, not({ k: 'nonEmpty', col: path })]))
    }
    case 'quant': {
      const inner = bind(cond.inner, env)
      const exists = (body: Bound): Bound => ({ k: 'exists', hops: cond.hops, inner: body, correlate: cond.correlate })
      if (cond.quant === 'some') return through(cond.via, exists(inner))
      if (cond.quant === 'none') return through(cond.via, not(exists(inner)))
      // all: no element for which the predicate is FALSE
      return through(cond.via, not(exists(test(inner, 'F'))))
    }
    case 'authQuant':
      return bindAuthQuant(cond, env)
    case 'check': {
      const target = policyBound(env.compiler.policy(cond.model, cond.operation), { auth: env.auth, compiler: env.compiler, named: {} })
      return through(cond.hops, target)
    }
  }
}

// ---------------------------------------------------------------------------
// operands

type Resolved = { k: 'column'; path: ColumnPath } | { k: 'value'; value: SqlValue | null }

/** The raw JS value of an operand that does not refer to a column. */
function rawValue(operand: Operand, env: Env): unknown {
  switch (operand.k) {
    case 'literal':
      return operand.value
    case 'null':
      return null
    case 'auth':
      return walk(env.auth, operand.members)
    case 'item':
      return walk(operand.name ? env.named[operand.name] : env.item, operand.members)
    case 'column':
    case 'outer':
      throw new UnsupportedPolicyError(`field "${operand.k === 'column' ? operand.path.field : operand.column.field}" cannot be used as a plain value here`)
  }
}

function walk(value: unknown, members: readonly string[]): unknown {
  let current = value
  for (const member of members) {
    if (current == null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[member]
  }
  return current
}

function resolve(operand: Operand, env: Env): Resolved {
  if (operand.k === 'column') return operand
  if (operand.k === 'outer') {
    throw new UnsupportedPolicyError(`field "${operand.column.field}" of the outer row cannot be used here`)
  }
  return { k: 'value', value: toSqlValue(rawValue(operand, env), describe(operand)) }
}

function describe(operand: Operand): string {
  if (operand.k === 'auth') return `auth().${operand.members.join('.')}`
  if (operand.k === 'item') return [operand.name || 'item', ...operand.members].join('.')
  return 'value'
}

function toSqlValue(value: unknown, what: string): SqlValue | null {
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
  if (typeof value === 'object' && !Array.isArray(value) && typeof (value as { toFixed?: unknown }).toFixed === 'function') {
    return String(value)
  }
  throw new UnsupportedPolicyError(`${what} is not a plain value and cannot be compared`)
}

function columnOperand(operand: Operand): ColumnPath {
  if (operand.k !== 'column') throw new UnsupportedPolicyError('expected a field of the model')
  return operand.path
}

/** Wraps a condition on the last table of `hops` so it applies to the first. */
function through(hops: readonly Hop[], leaf: Bound): Bound {
  return hops.reduceRight<Bound>((inner, hop) => ({ k: 'rel', hop, inner }), leaf)
}

// ---------------------------------------------------------------------------
// comparisons

function bindTruth(operand: Operand, env: Env): Bound {
  const r = resolve(operand, env)
  if (r.k === 'value') return { k: 'const', value: r.value === true ? true : r.value === false ? false : null }
  return through(r.path.hops, { k: 'cmp', col: r.path, op: '==', value: true })
}

function bindCmp(op: CmpOp, left: Operand, right: Operand, env: Env): Bound {
  // `auth() == null` / `auth() != null`
  if (left.k === 'auth' && left.members.length === 0) {
    const isNull = env.auth == null
    return { k: 'const', value: op === '==' ? isNull : !isNull }
  }

  const l = resolve(left, env)
  const r = resolve(right, env)

  if (l.k === 'value' && r.k === 'value') return { k: 'const', value: compareValues(l.value, op, r.value) }
  if (l.k === 'column' && r.k === 'column') return bindColumns(l.path, op, r.path)

  // column vs value; normalize to `column op value`
  const [path, value, normOp] =
    l.k === 'column' ? [l.path, (r as { value: SqlValue | null }).value, op] : [(r as { path: ColumnPath }).path, (l as { value: SqlValue | null }).value, flip(op)]

  if (value === null) {
    // ZenStack: `x == null` -> IS NULL, `x != null` -> IS NOT NULL, other operators -> NULL.
    // Through relations, IS NULL is also TRUE when the related row is missing.
    const present = through(path.hops, { k: 'notnull', col: path })
    if (normOp === '==') return test(present, 'NT')
    if (normOp === '!=') return test(present, 'T')
    return { k: 'const', value: null }
  }
  return through(path.hops, { k: 'cmp', col: path, op: normOp, value })
}

function bindColumns(left: ColumnPath, op: CmpOp, right: ColumnPath): Bound {
  if (left.hops.length === 0 && right.hops.length === 0) return { k: 'cmpcols', left, op, right }
  // one plain column against a column one relation away (validated when compiling)
  const [near, far] = left.hops.length === 0 ? [left, right] : [right, left]
  const hop = far.hops[0]
  if (near.hops.length !== 0 || far.hops.length !== 1 || !hop || (op !== '==' && op !== '!=')) {
    throw new UnsupportedPolicyError('comparing two fields across relations is not supported in this form')
  }
  const equal: Bound = { k: 'tuple', hop, local: near, remote: far }
  return op === '==' ? equal : not(equal)
}

function bindIn(left: Operand, items: Operand[], env: Env): Bound {
  const l = resolve(left, env)
  const values = items.map((item) => toSqlValue(rawValue(item, env), 'list item'))
  return inValues(l, values)
}

function inValues(l: Resolved, values: (SqlValue | null)[]): Bound {
  if (l.k === 'value') {
    if (l.value === null || values.length === 0) return { k: 'const', value: false }
    if (values.some((v) => v !== null && compareValues(l.value, '==', v) === true)) return { k: 'const', value: true }
    return { k: 'const', value: values.some((v) => v === null) ? null : false }
  }
  if (values.length === 0) return { k: 'const', value: false }
  if (values.some((v) => v === null)) throw new UnsupportedPolicyError('null inside an "in" list is not supported')
  return through(l.path.hops, { k: 'in', col: l.path, values: values as SqlValue[] })
}

/** `x in listField`, `x in auth().list` */
function bindInArray(left: Operand, array: Operand, env: Env): Bound {
  if (array.k !== 'column') {
    const list = rawValue(array, env)
    // ZenStack compares with a NULL array when the value is missing
    if (list === null || list === undefined) return { k: 'const', value: left.k === 'column' ? null : false }
    if (!Array.isArray(list)) throw new UnsupportedPolicyError(`${describe(array)} must be a list`)
    return inValues(resolve(left, env), list.map((v) => toSqlValue(v, 'list item')))
  }
  const l = resolve(left, env)
  if (l.k === 'value') {
    if (l.value === null) return { k: 'const', value: false }
    return through(array.path.hops, { k: 'anyEq', value: l.value, col: array.path })
  }
  return { k: 'anyEqCols', left: l.path, array: array.path }
}

function bindLike(cond: Extract<Cond, { k: 'like' }>, env: Env): Bound {
  const searchValue = toSqlValue(rawValue(cond.search, env), 'search value')
  // ZenStack: coalesce(search, '')
  const search = searchValue === null ? '' : String(searchValue instanceof Date ? searchValue.toISOString() : searchValue)
  const field = resolve(cond.field, env)

  if (field.k === 'value') {
    if (field.value === null) return { k: 'const', value: null }
    let text = String(field.value)
    let needle = search
    if (cond.insensitive) {
      text = text.toLowerCase()
      needle = needle.toLowerCase()
    }
    const hit = cond.match === 'contains' ? text.includes(needle) : cond.match === 'startsWith' ? text.startsWith(needle) : text.endsWith(needle)
    return { k: 'const', value: hit }
  }

  const escaped = search.replace(/[\\%_]/g, (c) => `\\${c}`)
  const pattern = cond.match === 'contains' ? `%${escaped}%` : cond.match === 'startsWith' ? `${escaped}%` : `%${escaped}`
  return through(field.path.hops, { k: 'like', col: field.path, pattern, insensitive: cond.insensitive })
}

function bindArrayFn(cond: Extract<Cond, { k: 'arrayFn' }>, env: Env): Bound {
  const path = columnOperand(cond.field)
  let values: (SqlValue | null)[]
  if (Array.isArray(cond.arg)) {
    values = cond.arg.map((a) => toSqlValue(rawValue(a, env), 'list item'))
  } else {
    const raw = rawValue(cond.arg, env)
    if (cond.fn === 'has') {
      values = [toSqlValue(raw, 'value')]
    } else {
      // a missing list makes the comparison NULL
      if (raw === null || raw === undefined) return { k: 'const', value: null }
      if (!Array.isArray(raw)) throw new UnsupportedPolicyError(`${describe(cond.arg)} must be a list`)
      values = raw.map((v) => toSqlValue(v, 'list item'))
    }
  }
  // a list never contains NULL elements, so a NULL can never match
  if (cond.fn === 'has' && values[0] === null) return through(path.hops, and([{ k: 'const', value: false }]))
  if (values.some((v) => v === null)) throw new UnsupportedPolicyError('null inside a list is not supported')
  if (values.length === 0) {
    // every list contains the empty list; no list overlaps with it
    return cond.fn === 'hasEvery' ? through(path.hops, { k: 'notnull', col: path }) : { k: 'const', value: false }
  }
  const op = cond.fn === 'hasSome' ? '&&' : '@>'
  return through(path.hops, { k: 'array', col: path, op, values: values as SqlValue[] })
}

// ---------------------------------------------------------------------------
// collections on auth()

function bindAuthQuant(cond: Extract<Cond, { k: 'authQuant' }>, env: Env): Bound {
  const receiver = rawValue(cond.receiver, env)
  // ZenStack: a missing collection makes the predicate NULL
  if (!receiver) return { k: 'const', value: null }

  if (!cond.usesThis) {
    // no reference to the row: ZenStack evaluates the whole predicate in JavaScript
    const value = evaluateJs(cond.expr, {
      auth: env.auth,
      thisValue: env.item,
      bindings: env.named,
      model: cond.model,
      operation: cond.operation,
    })
    return { k: 'const', value: value === true ? true : value === false ? false : null }
  }

  if (!Array.isArray(receiver)) throw new UnsupportedPolicyError(`${describe(cond.receiver)} must be a list`)
  const perItem = receiver.map((item) =>
    bind(cond.inner!, { ...env, item, named: cond.binding ? { ...env.named, [cond.binding]: item } : env.named }),
  )
  if (cond.quant === 'some') return or(perItem)
  if (cond.quant === 'all') return and(perItem)
  return not(or(perItem))
}

// ---------------------------------------------------------------------------
// values

/** SQL comparison of two known values, including NULL semantics. */
/** ZenStack's comparison of two known values; NULL for an ordering comparison with null. */
export function compareValues(a: SqlValue | null, op: CmpOp, b: SqlValue | null): Tri {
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

export type { Bound, ElectricWhere, SqlValue } from './emit.js'
export type { Column } from './schema-info.js'
