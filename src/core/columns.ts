import type { SchemaDef } from '@zenstackhq/schema'
import { columnOf, isColumnField } from './schema-info.js'

/** Database column -> field name for every plain column of a model (`@map` resolved). */
export function columnMap(schema: SchemaDef, model: string): Record<string, string> {
  const def = schema.models[model]
  if (!def) throw new Error(`Unknown model "${model}"`)
  const map: Record<string, string> = {}
  for (const field of Object.values(def.fields)) {
    if (isColumnField(field)) map[columnOf(field)] = field.name
  }
  return map
}
