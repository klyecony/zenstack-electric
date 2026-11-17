import type { Expression, SchemaDef } from '@zenstackhq/schema'
import { UnsupportedPolicyError } from './errors.js'
import { requireModel, resolvePath, type ColumnPath } from './schema-info.js'

/**
 * Phase 1: ZenStack policy expressions -> an intermediate form that no longer
 * depends on the schema AST, but still has `auth()` as a placeholder.
 */

export type CmpOp = '==' | '!=' | '<' | '<=' | '>' | '>='

export type Operand =
  | { k: 'column'; path: ColumnPath }
  | { k: 'literal'; value: string | number | boolean }
  | { k: 'null' }
  /** `auth().a.b` – members empty means `auth()` itself */
  | { k: 'auth'; members: string[] }

export type Cond =
  | { k: 'const'; value: boolean }
  | { k: 'and'; items: Cond[] }
  | { k: 'or'; items: Cond[] }
  | { k: 'not'; item: Cond }
  | { k: 'cmp'; op: CmpOp; left: Operand; right: Operand }
  | { k: 'in'; left: Operand; items: Operand[] }

export type CompiledPolicy = { allows: Cond[]; denies: Cond[] }

const CMP_OPS = new Set<string>(['==', '!=', '<', '<=', '>', '>='])

/** Model-level `@@allow` / `@@deny` rules that apply to reading. */
export function readRules(schema: SchemaDef, model: string): { kind: 'allow' | 'deny'; condition: Expression }[] {
  const attrs = requireModel(schema, model).attributes ?? []
  const rules: { kind: 'allow' | 'deny'; condition: Expression }[] = []
  for (const attr of attrs) {
    if (attr.name !== '@@allow' && attr.name !== '@@deny') continue
    const ops = attr.args?.[0]?.value
    const condition = attr.args?.[1]?.value
    if (!ops || ops.kind !== 'literal' || typeof ops.value !== 'string' || !condition) {
      throw new UnsupportedPolicyError(`cannot read ${attr.name} on model "${model}"`)
    }
    const list = ops.value.split(',').map((s) => s.trim())
    if (list.includes('read') || list.includes('all')) {
      rules.push({ kind: attr.name === '@@allow' ? 'allow' : 'deny', condition })
    }
  }
  return rules
}

export function compileModelPolicy(schema: SchemaDef, model: string): CompiledPolicy {
  const allows: Cond[] = []
  const denies: Cond[] = []
  for (const rule of readRules(schema, model)) {
    const cond = compileCondition(schema, model, rule.condition)
    ;(rule.kind === 'allow' ? allows : denies).push(cond)
  }
  return { allows, denies }
}

export function compileCondition(schema: SchemaDef, model: string, expr: Expression): Cond {
  const ctx = new Ctx(schema, model)
  return ctx.cond(expr)
}

class Ctx {
  constructor(
    readonly schema: SchemaDef,
    readonly model: string,
  ) {}

  cond(expr: Expression): Cond {
    switch (expr.kind) {
      case 'literal':
        if (typeof expr.value === 'boolean') return { k: 'const', value: expr.value }
        throw new UnsupportedPolicyError(`non-boolean literal used as condition: ${JSON.stringify(expr.value)}`)
      case 'unary':
        return { k: 'not', item: this.cond(expr.operand) }
      case 'binary':
        return this.binary(expr.left, expr.op, expr.right)
      case 'field':
      case 'member': {
        // A boolean field used as a condition, e.g. `published` or `project.archived`.
        const operand = this.operand(expr)
        if (operand.k === 'column' && operand.path.type !== 'Boolean') {
          throw new UnsupportedPolicyError(`field "${operand.path.field}" is not boolean and cannot be used as a condition`)
        }
        return { k: 'cmp', op: '==', left: operand, right: { k: 'literal', value: true } }
      }
      case 'call':
        throw new UnsupportedPolicyError(`function "${expr.function}()" is not supported yet`)
      default:
        throw new UnsupportedPolicyError(`expression "${expr.kind}" is not supported as a condition`)
    }
  }

  private binary(left: Expression, op: string, right: Expression): Cond {
    if (op === '&&') return { k: 'and', items: [this.cond(left), this.cond(right)] }
    if (op === '||') return { k: 'or', items: [this.cond(left), this.cond(right)] }
    if (op === '?' || op === '!' || op === '^') {
      throw new UnsupportedPolicyError('collection predicates (?[...], ![...], ^[...]) are not supported yet')
    }
    if (op === 'in') return this.inList(left, right)
    if (!CMP_OPS.has(op)) throw new UnsupportedPolicyError(`operator "${op}" is not supported`)

    if (isAuthCall(left) || isAuthCall(right)) return this.authCompare(left, op as CmpOp, right)

    const l = this.operand(left)
    const r = this.operand(right)
    if (l.k === 'column' && r.k === 'column' && (l.path.hops.length > 0 || r.path.hops.length > 0)) {
      throw new UnsupportedPolicyError('comparing two fields across relations is not supported yet')
    }
    return { k: 'cmp', op: op as CmpOp, left: l, right: r }
  }

  /** `auth() == null`, `auth() == owner`, `auth() == this` – ZenStack compares by id fields. */
  private authCompare(left: Expression, op: CmpOp, right: Expression): Cond {
    if (op !== '==' && op !== '!=') throw new UnsupportedPolicyError(`operator "${op}" cannot be used with auth()`)
    const other = isAuthCall(left) ? right : left
    if (other.kind === 'null') {
      return { k: 'cmp', op, left: { k: 'auth', members: [] }, right: { k: 'null' } }
    }
    const authModel = this.schema.authType
    if (!authModel || !this.schema.models[authModel]) {
      throw new UnsupportedPolicyError('comparing with auth() needs the auth type to be a model')
    }
    const idFields = requireModel(this.schema, authModel).idFields
    const otherMembers = this.memberChain(other)
    const parts: Cond[] = idFields.map((id) => ({
      k: 'cmp',
      op: '==',
      left: { k: 'auth', members: [id] },
      right: { k: 'column', path: resolvePath(this.schema, this.model, [...otherMembers, id]) },
    }))
    const all: Cond = parts.length === 1 ? parts[0]! : { k: 'and', items: parts }
    return op === '==' ? all : { k: 'not', item: all }
  }

  private inList(left: Expression, right: Expression): Cond {
    if (right.kind !== 'array') throw new UnsupportedPolicyError('"in" is only supported with a literal list')
    const items = right.items.map((item) => {
      if (item.kind !== 'literal') throw new UnsupportedPolicyError('"in" is only supported with a literal list')
      return this.operand(item)
    })
    return { k: 'in', left: this.operand(left), items }
  }

  operand(expr: Expression): Operand {
    switch (expr.kind) {
      case 'literal':
        return { k: 'literal', value: expr.value }
      case 'null':
        return { k: 'null' }
      case 'field':
        return { k: 'column', path: resolvePath(this.schema, this.model, [expr.field]) }
      case 'this':
        return { k: 'column', path: resolvePath(this.schema, this.model, this.idOnly()) }
      case 'member': {
        if (isAuthCall(expr.receiver)) return { k: 'auth', members: [...expr.members] }
        return { k: 'column', path: resolvePath(this.schema, this.model, this.memberChain(expr)) }
      }
      case 'call':
        if (expr.function === 'auth') return { k: 'auth', members: [] }
        throw new UnsupportedPolicyError(`function "${expr.function}()" is not supported yet`)
      default:
        throw new UnsupportedPolicyError(`expression "${expr.kind}" is not supported here`)
    }
  }

  /** Field path of `field`, `a.b.c` or `this.a`, relative to the current model. */
  private memberChain(expr: Expression): string[] {
    if (expr.kind === 'field') return [expr.field]
    if (expr.kind === 'this') return []
    if (expr.kind === 'member') {
      if (expr.receiver.kind === 'this') return [...expr.members]
      if (expr.receiver.kind === 'field') return [expr.receiver.field, ...expr.members]
      if (isBefore(expr.receiver)) throw new UnsupportedPolicyError('before() only exists in post-update rules')
    }
    throw new UnsupportedPolicyError(`unsupported field reference "${expr.kind}"`)
  }

  private idOnly(): string[] {
    const ids = requireModel(this.schema, this.model).idFields
    if (ids.length !== 1) throw new UnsupportedPolicyError(`"this" needs a single id field on "${this.model}"`)
    return [ids[0]!]
  }
}

function isAuthCall(expr: Expression): boolean {
  return expr.kind === 'call' && expr.function === 'auth'
}

function isBefore(expr: Expression): boolean {
  return expr.kind === 'call' && expr.function === 'before'
}
