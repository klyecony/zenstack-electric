// Checks that the comparison with ZenStack (test/equivalence.test.ts) has teeth:
// each entry plants one bug in the compiler, and the test run must fail.
// A mutation that survives means the fixture data does not exercise that rule.
//
//   npm run test:mutations
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

/** [file, original, replacement, what breaks] */
const mutations = [
  ['src/core/bind.ts', "return policy.denies.map((c) => test(bind(c, env), 'NT'))", "return policy.denies.map((c) => test(bind(c, env), 'F'))", '@@deny treated as "is FALSE" instead of "is not TRUE"'],
  ['src/core/emit.ts', 'return sqlOr([...nulls, whenFalse])', 'return whenFalse', 'NULL columns ignored in "not TRUE"'],
  ['src/core/emit.ts', 'return sqlOr([this.missing(hop), onRelated])', 'return onRelated', 'missing related row ignored'],
  ['src/core/emit.ts', "return sqlOr([...nullable.map((c) => `${quoteIdent(c)} IS NULL`), `NOT (${sql})`])", 'return `NOT (${sql})`', 'NULL key ignored in "no such child"'],
  ['src/core/emit.ts', 'if (positive) return sql\n', 'if (true) return sql\n', '"none" and "all" emitted like "some"'],
  ['src/core/bind.ts', "return through(cond.via, not(exists(test(inner, 'F'))))", "return through(cond.via, not(exists(test(inner, 'NT'))))", '"all" counts NULL as a violation'],
  ['src/core/bind.ts', "if (cond.quant === 'none') return through(cond.via, not(exists(inner)))", "if (cond.quant === 'none') return through(cond.via, exists(inner))", '"none" emitted as "some"'],
  ['src/core/bind.ts', "return through(cond.via, not(exists(test(inner, 'F'))))", "return not({ k: 'exists', hops: [...cond.via, ...cond.hops], inner: test(inner, 'F'), correlate: cond.correlate })", 'collection behind a to-one relation: TRUE instead of NULL when that row is missing'],
  ['src/core/emit.ts', 'const extra = i === lastIndex ? b.correlate : []', 'const extra = []', 'comparison with the outer row dropped'],
  ['src/core/emit.ts', "return sqlOr([this.missing(hop), ...localIsNull, this.related(hop, remote.nullable ? `${remoteRef} IS NULL` : false), equal])", 'return sqlOr([this.missing(hop), ...localIsNull, equal])', 'NULL on the far side of a cross-relation comparison ignored'],
  ['src/core/bind.ts', "return op === '==' ? equal : not(equal)", 'return equal', '!= across a relation emitted as =='],
  ['src/core/bind.ts', "const escaped = search.replace(/[\\\\%_]/g, (c) => `\\\\${c}`)", 'const escaped = search', 'LIKE wildcards in the search value not escaped'],
  ['src/core/bind.ts', "const search = searchValue === null ? ''", "const search = searchValue === null ? 'never-matches'", 'missing search value not treated as empty string'],
  ['src/core/emit.ts', "const op = b.insensitive ? 'ILIKE' : 'LIKE'", "const op = 'LIKE'", 'case-insensitive flag ignored'],
  ['src/core/bind.ts', "const op = cond.fn === 'hasSome' ? '&&' : '@>'", "const op = '@>'", 'hasSome emitted as hasEvery'],
  ['src/core/bind.ts', "return through(path.hops, and([{ k: 'const', value: null }, not({ k: 'nonEmpty', col: path })]))", "return through(path.hops, not({ k: 'nonEmpty', col: path }))", 'isEmpty() TRUE for empty lists (ZenStack yields NULL)'],
  ['src/core/bind.ts', "return through(array.path.hops, { k: 'anyEq', value: l.value, col: array.path })", "return { k: 'const', value: false }", '"value in listField" always false'],
  ['src/core/bind.ts', "if (!receiver) return { k: 'const', value: null }", "if (!receiver) return { k: 'const', value: false }", 'missing auth() collection FALSE instead of NULL'],
  ['src/core/bind.ts', "if (cond.quant === 'all') return and(perItem)", "if (cond.quant === 'all') return or(perItem)", '"all" on auth() emitted as "some"'],
  ['src/core/js-eval.ts', 'return !evaluateJs(expr.operand, ctx)', 'return evaluateJs(expr.operand, ctx)', 'negation inside auth() predicate dropped'],
  ['src/core/js-eval.ts', "if (expr.op === '!') return left.every(test)", "if (expr.op === '!') return left.some(test)", '"all" on auth() (JS path) emitted as "some"'],
  ['src/core/schema-info.ts', "if (model !== toModel) order = sorted[0] === model ? ['A', 'B'] : ['B', 'A']", "if (model !== toModel) order = sorted[0] === model ? ['B', 'A'] : ['A', 'B']", 'many-to-many join columns swapped'],
  ['src/core/bind.ts', "const target = policyBound(env.compiler.policy(cond.model, cond.operation)", "const target = policyBound(env.compiler.policy(cond.model, 'read')", 'check(rel, op) ignores the operation'],
  ['src/core/emit.ts', "return this.noneReachable(hop.local, hop.remote, hop, [], hop.localNullable, hop.remoteNullable ? hop.remote : [])", 'return false', 'rows without a related row (key on the other side) dropped'],
  ['src/core/read-access.ts', "if (part.kind === 'field') conditions.push(fieldCondition(compiler, part.model, part.fields[0]!, auth))", '', 'field-level policy ignored: a protected field is readable wherever the row is'],
  ['src/core/bind.ts', "const allowed: Bound = policy.allows.length === 0 ? { k: 'const', value: true }", "const allowed: Bound = policy.allows.length === 0 ? { k: 'const', value: false }", 'a field with only @deny rules is never readable'],
  ['src/core/parts.ts', "const whenMissing = kind === 'sub' ? 'absent' : 'null'", "const whenMissing = 'null'", 'fields of a sub model are null instead of left out'],
  ['src/core/parts.ts', "out[field] = part.lists.includes(field) ? [] : null", 'out[field] = null', 'a hidden list field is null instead of []'],
  ['src/core/read-access.ts', "const conditions: Bound[] = [modelCondition(compiler, part.model, auth)]", "const conditions: Bound[] = part.kind === 'base' ? [] : [modelCondition(compiler, part.model, auth)]", 'inherited fields readable without the base model policy'],
  ['src/core/emit.ts', "return col.enumValues ? `${quoteIdent(col.column)}::text` : quoteIdent(col.column)", 'return quoteIdent(col.column)', 'enum columns compared without text cast (Electric rejects that; Postgres accepts it)'],
]

// The last mutation is only visible to Electric, not to Postgres.
const ELECTRIC_ONLY = new Set(['enum columns compared without text cast (Electric rejects that; Postgres accepts it)'])

function run(args) {
  try {
    execFileSync('npx', ['vitest', 'run', ...args], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

const electric = process.argv.includes('--electric')
const testArgs = electric ? ['--config', 'vitest.electric.config.ts', 'test/electric/shapes.test.ts'] : ['test/equivalence.test.ts']

if (!run(testArgs)) {
  console.error('The tests fail without any mutation. Fix that first.')
  process.exit(2)
}

let survived = 0
for (const [file, original, replacement, what] of mutations) {
  if (!electric && ELECTRIC_ONLY.has(what)) continue
  const source = readFileSync(file, 'utf8')
  if (source.split(original).length > 2) {
    console.log(`AMBIGUOUS ${what}\n          (text occurs more than once in ${file}; make it specific)`)
    survived++
    continue
  }
  if (!source.includes(original)) {
    console.log(`STALE     ${what}\n          (text not found in ${file}; update test/mutations.mjs)`)
    survived++
    continue
  }
  writeFileSync(file, source.replace(original, replacement))
  let caught
  try {
    caught = !run(testArgs)
  } finally {
    writeFileSync(file, source)
  }
  console.log(`${caught ? 'caught  ' : 'SURVIVED'}  ${what}`)
  if (!caught) survived++
}

console.log(survived === 0 ? `\nAll planted bugs were caught.` : `\n${survived} planted bug(s) were not caught.`)
process.exit(survived === 0 ? 0 : 1)
