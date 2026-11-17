import type { FieldDef, SchemaDef } from '@zenstackhq/schema'
import { AccessError } from './errors.js'
import { ancestors, descendants, hasFieldReadPolicy, isColumnField, requireModel } from './schema-info.js'

/**
 * A model is read as one or more shapes ("parts"), because an Electric shape
 * is one table with one row filter:
 *
 * - `root`  – the model's own table. Its rows decide which rows exist.
 * - `base`  – the table of a base model (`Video extends Asset`): the inherited fields.
 * - `sub`   – the table of a sub model, when a base model is read: that sub model's fields.
 * - `field` – one field with a field-level read policy, which can hide the value per row.
 *
 * Every part is filtered by the policy of the model whose table it reads,
 * exactly like ZenStack filters each side of its joins. The parts are joined
 * on the id by `mergeParts`.
 */
export type PartKind = 'root' | 'base' | 'sub' | 'field'

export type ShapePartInfo = {
  /** unique within the model: the table's model name, or `Model.field` for a field part */
  name: string
  kind: PartKind
  /** model whose table this part reads */
  model: string
  /** id fields; every part delivers them */
  key: string[]
  /** fields this part delivers besides the key */
  fields: string[]
  /** those of `fields` that are scalar lists; ZenStack reads a missing list as `[]`, never as `null` */
  lists: string[]
  /** name of a part that must have a row for this one to count */
  requires?: string
  /**
   * What the fields are for a row this part has nothing for: `null` (inherited
   * and protected fields), or left out (fields of a sub model the row is not,
   * or may not be read as).
   */
  whenMissing: 'null' | 'absent'
}

/** Fields of the model's own table that can be synced at all. */
function ownFields(schema: SchemaDef, model: string): FieldDef[] {
  return Object.values(requireModel(schema, model).fields).filter((f) => isColumnField(f) && !f.omit)
}

function tableParts(
  schema: SchemaDef,
  model: string,
  kind: 'root' | 'base' | 'sub',
  requires: string | undefined,
): ShapePartInfo[] {
  const key = [...requireModel(schema, model).idFields]
  const whenMissing = kind === 'sub' ? 'absent' : 'null'
  const plain: string[] = []
  const fieldParts: ShapePartInfo[] = []
  for (const field of ownFields(schema, model)) {
    if (key.includes(field.name)) continue
    if (!hasFieldReadPolicy(field)) {
      plain.push(field.name)
      continue
    }
    fieldParts.push({
      name: `${model}.${field.name}`,
      kind: 'field',
      model,
      key,
      fields: [field.name],
      lists: field.array ? [field.name] : [],
      // a protected field of a joined table only counts when that table's row does
      ...(kind === 'root' ? {} : { requires: model }),
      whenMissing: 'null',
    })
  }
  const lists = plain.filter((f) => requireModel(schema, model).fields[f]?.array)
  return [{ name: model, kind, model, key, fields: plain, lists, ...(requires ? { requires } : {}), whenMissing }, ...fieldParts]
}

/** A row as ZenStack would return it: list fields that are NULL in the database become `[]`. */
export function withEmptyLists<Row extends Record<string, unknown>>(part: ShapePartInfo, row: Row): Row {
  if (!part.lists.some((f) => row[f] === null)) return row
  const out: Record<string, unknown> = { ...row }
  for (const field of part.lists) if (out[field] === null) out[field] = []
  return out as Row
}

/**
 * The parts `model` is read as. With `select`, only the parts that deliver a
 * selected field (and the parts those depend on) are returned.
 */
export function shapeParts(schema: SchemaDef, model: string, select?: readonly string[]): ShapePartInfo[] {
  if (!schema.models[model]) throw new AccessError('NOT_FOUND', `Unknown model "${model}"`)

  const parts: ShapePartInfo[] = [...tableParts(schema, model, 'root', undefined)]
  for (const base of ancestors(schema, model)) parts.push(...tableParts(schema, base, 'base', undefined))
  for (const sub of descendants(schema, model)) {
    parts.push(...tableParts(schema, sub.model, 'sub', sub.base === model ? undefined : sub.base))
  }
  if (!select) return parts

  const known = new Set(parts.flatMap((p) => [...p.key, ...p.fields]))
  const bad = select.filter((f) => !known.has(f))
  if (bad.length > 0) {
    throw new AccessError('BAD_REQUEST', `Cannot select ${bad.map((f) => `"${f}"`).join(', ')} on "${model}": ${bad.map((f) => whyNot(schema, model, f)).join(', ')}`)
  }
  const wanted = new Set(select)
  const narrowed = parts.map((p) => ({ ...p, fields: p.fields.filter((f) => wanted.has(f)), lists: p.lists.filter((f) => wanted.has(f)) }))
  // keep a part when it delivers something, or when a kept part depends on it
  const keep = new Set<string>([model])
  for (const part of narrowed) if (part.fields.length > 0) keep.add(part.name)
  let grew = true
  while (grew) {
    grew = false
    for (const part of narrowed) {
      if (keep.has(part.name) && part.requires && !keep.has(part.requires)) {
        keep.add(part.requires)
        grew = true
      }
    }
  }
  return narrowed.filter((p) => keep.has(p.name))
}

function whyNot(schema: SchemaDef, model: string, field: string): string {
  for (const m of [model, ...ancestors(schema, model), ...descendants(schema, model).map((d) => d.model)]) {
    const def = requireModel(schema, m).fields[field]
    if (!def) continue
    if (def.omit) return `"${field}" is @omit`
    if (def.relation) return `"${field}" is a relation`
    return `"${field}" is not a plain column`
  }
  return `"${field}" does not exist`
}

/**
 * Joins the rows of all parts on the id.
 * `rows[i]` are the rows of `parts[i]`, with field names as keys.
 */
export function mergeParts(parts: readonly ShapePartInfo[], rows: readonly (readonly Record<string, unknown>[])[]): Record<string, unknown>[] {
  const root = parts[0]
  if (!root) return []
  const keyOf = (row: Record<string, unknown>) => JSON.stringify(root.key.map((f) => row[f]))
  const indexes = parts.map((_, i) => (i === 0 ? undefined : new Map((rows[i] ?? []).map((row) => [keyOf(row), row]))))

  return (rows[0] ?? []).map((rootRow) => {
    const out: Record<string, unknown> = { ...rootRow }
    const key = keyOf(rootRow)
    /** per part: 'present', or how its fields look when it is missing */
    const state = new Map<string, 'present' | 'null' | 'absent'>([[root.name, 'present']])
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!
      const required = part.requires ? (state.get(part.requires) ?? 'absent') : 'present'
      const row = required === 'present' ? indexes[i]!.get(key) : undefined
      if (row) {
        state.set(part.name, 'present')
        for (const field of part.fields) out[field] = row[field]
        continue
      }
      // without the part it depends on, a part is missing the same way that one is
      const missing = required === 'present' ? part.whenMissing : required
      state.set(part.name, missing)
      if (missing === 'null') for (const field of part.fields) out[field] = part.lists.includes(field) ? [] : null
    }
    return out
  })
}
