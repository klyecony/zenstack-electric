/** Import rules between the layers, so later parts can move into their own packages. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, test } from 'vitest'

const SRC = join(import.meta.dirname, '..', 'src')

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

function imports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  return [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]!)
}

const rules: Record<string, (spec: string) => boolean> = {
  // core: only the schema types, nothing from other layers
  core: (spec) => spec.startsWith('./') || spec === '@zenstackhq/schema',
  // server and client: core plus their own files, never each other
  server: (spec) => spec.startsWith('./') || spec.startsWith('../core/') || spec === '@zenstackhq/schema',
  client: (spec) => spec.startsWith('./') || spec.startsWith('../core/') || spec === '@zenstackhq/schema',
  // plugin: the only layer that runs inside the ZenStack client
  plugin: (spec) => spec.startsWith('./') || spec.startsWith('../core/') || spec === '@zenstackhq/orm',
  // tanstack-db: builds on the client, and is the only layer that knows TanStack DB
  'tanstack-db': (spec) =>
    spec.startsWith('./') || spec.startsWith('../core/') || spec.startsWith('../client/') || spec === '@zenstackhq/schema' || spec.startsWith('@tanstack/'),
}

test.each(Object.keys(rules))('%s only imports what it may', (layer) => {
  for (const file of files(join(SRC, layer))) {
    for (const spec of imports(file)) {
      expect(rules[layer]!(spec), `${relative(SRC, file)} imports "${spec}"`).toBe(true)
    }
  }
})
