// Asks a running Electric which `where` forms it accepts, and whether it
// returns the same rows as Postgres for them.
//
//   npm run electric:up && npm run electric:probe
//
// The result decides which SQL the compiler may emit. Run it again after
// upgrading Electric.
import pg from 'pg'

const ELECTRIC = process.env.ELECTRIC_URL ?? 'http://localhost:30019'
const DATABASE = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:54329/electric'

const db = new pg.Client({ connectionString: DATABASE })
await db.connect()

await db.query(`
  DROP TABLE IF EXISTS "ProbeDoc", "ProbeMember", "ProbeOrg", "ProbeLink" CASCADE;
  DROP TYPE IF EXISTS probe_role;
  CREATE TYPE probe_role AS ENUM ('ADMIN', 'MEMBER');
  CREATE TABLE "ProbeOrg" (id text PRIMARY KEY, name text NOT NULL, archived boolean, "ownerId" text);
  CREATE TABLE "ProbeMember" (id text PRIMARY KEY, "orgId" text REFERENCES "ProbeOrg", "userId" text NOT NULL, role probe_role NOT NULL);
  CREATE TABLE "ProbeDoc" (
    id text PRIMARY KEY, "orgId" text REFERENCES "ProbeOrg", "ownerId" text, title text NOT NULL,
    status probe_role, tags text[] NOT NULL DEFAULT '{}', n int, created timestamp(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "ProbeLink" (a text NOT NULL, b text NOT NULL, PRIMARY KEY (a, b));
  INSERT INTO "ProbeOrg" VALUES ('o1', 'one', false, 'u1'), ('o2', 'two', true, 'u2'), ('o3', 'three', NULL, NULL);
  INSERT INTO "ProbeMember" VALUES ('m1', 'o1', 'u1', 'ADMIN'), ('m2', 'o1', 'u2', 'MEMBER'), ('m3', 'o2', 'u2', 'ADMIN'), ('m4', NULL, 'u3', 'MEMBER');
  INSERT INTO "ProbeDoc" (id, "orgId", "ownerId", title, status, tags, n) VALUES
    ('d1', 'o1', 'u1', 'alpha', 'ADMIN', '{a,b}', 1),
    ('d2', 'o1', 'u2', 'beta_x', 'MEMBER', '{b}', 5),
    ('d3', 'o2', 'u2', 'gam%ma', NULL, '{}', NULL),
    ('d4', 'o3', NULL, 'Delta', 'MEMBER', '{c}', 9),
    ('d5', NULL, 'u1', 'eps', 'ADMIN', '{a}', 3);
  INSERT INTO "ProbeLink" VALUES ('d1', 'u1'), ('d2', 'u1'), ('d3', 'u2');
`)

const member = (n) => `"orgId" IN (SELECT "orgId" FROM "ProbeMember" WHERE "userId" = $${n})`

/** [label, where, params] – all on table "ProbeDoc" */
const probes = [
  ['column = param', `"ownerId" = $1`, ['u1']],
  ['IS NULL / OR', `"ownerId" IS NULL OR "n" > 4`, []],
  ['IN list of params', `"ownerId" IN ($1, $2)`, ['u1', 'u2']],
  ['<> and AND', `"title" <> $1 AND "n" >= 1`, ['alpha']],
  ['boolean literal in subquery', `"orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = true)`, []],
  ['subquery', member(1), ['u1']],
  ['subquery OR column', `"ownerId" = $1 OR ${member(1)}`, ['u2']],
  ['subquery OR IS NULL', `"orgId" IS NULL OR "orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived IS NULL)`, []],
  ['two subqueries with OR', `"orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = true) OR ${member(1)}`, ['u1']],
  ['two subqueries with AND', `"orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = false) AND ${member(1)}`, ['u2']],
  ['nested subquery', `"orgId" IN (SELECT id FROM "ProbeOrg" WHERE id IN (SELECT "orgId" FROM "ProbeMember" WHERE "userId" = $1))`, ['u1']],
  ['NOT (x IN (subquery))', `NOT ("orgId" IN (SELECT "orgId" FROM "ProbeMember" WHERE "userId" = $1 AND "orgId" IS NOT NULL))`, ['u1']],
  ['x NOT IN (subquery)', `"orgId" NOT IN (SELECT "orgId" FROM "ProbeMember" WHERE "userId" = $1 AND "orgId" IS NOT NULL)`, ['u1']],
  ['IS NULL OR NOT (x IN (subquery))', `"orgId" IS NULL OR NOT ("orgId" IN (SELECT "orgId" FROM "ProbeMember" WHERE "userId" = $1 AND "orgId" IS NOT NULL))`, ['u1']],
  ['row-value IN (subquery)', `("orgId", "ownerId") IN (SELECT "orgId", "userId" FROM "ProbeMember")`, []],
  ['row-value IN (subquery) with where', `("id", "ownerId") IN (SELECT a, b FROM "ProbeLink" WHERE b = $1)`, ['u1']],
  ['row-value IN (subquery) OR column', `("orgId", "ownerId") IN (SELECT "orgId", "userId" FROM "ProbeMember" WHERE role::text = $1) OR "n" = 9`, ['ADMIN']],
  ['row-value IN (subquery) AND column', `("orgId", "ownerId") IN (SELECT "orgId", "userId" FROM "ProbeMember") AND "n" < 5`, []],
  ['NOT (row-value IN (subquery))', `NOT (("orgId", "ownerId") IN (SELECT "orgId", "userId" FROM "ProbeMember" WHERE "orgId" IS NOT NULL))`, []],
  ['row-value IN, guarded for NULL', `"orgId" IS NULL OR "ownerId" IS NULL OR NOT (("orgId", "ownerId") IN (SELECT "orgId", "userId" FROM "ProbeMember" WHERE "orgId" IS NOT NULL))`, []],
  // Known bug in 1.8.1: the selected columns are ordered by name, the left side is not.
  // The compiler therefore always writes the pairs ordered by the selected column.
  ['row-value IN, selected columns not in name order', `("ownerId", "orgId") IN (SELECT "userId", "orgId" FROM "ProbeMember")`, []],
  ['EXISTS (correlated)', `EXISTS (SELECT 1 FROM "ProbeMember" m WHERE m."orgId" = "ProbeDoc"."orgId")`, []],
  ['schema-qualified subquery table', `"orgId" IN (SELECT id FROM "public"."ProbeOrg" WHERE archived = true)`, []],
  ['enum = param', `"status" = $1`, ['ADMIN']],
  ['enum::text = param', `"status"::text = $1`, ['ADMIN']],
  ['enum::text IN list', `"status"::text IN ($1, $2)`, ['ADMIN', 'MEMBER']],
  ['enum::text <> param', `"status"::text <> $1`, ['ADMIN']],
  ['enum in subquery, with ::text', `"orgId" IN (SELECT "orgId" FROM "ProbeMember" WHERE role::text = $1)`, ['ADMIN']],
  ['enum in subquery, no cast', `"orgId" IN (SELECT "orgId" FROM "ProbeMember" WHERE role = $1)`, ['ADMIN']],
  ['LIKE param', `"title" LIKE $1`, ['%a%']],
  ['LIKE with escaped wildcard', `"title" LIKE $1`, ['%\\%%']],
  ['LIKE with escaped underscore', `"title" LIKE $1`, ['%\\_%']],
  ["LIKE ... ESCAPE '\\'", `"title" LIKE $1 ESCAPE '\\'`, ['%\\_%']],
  ['NOT LIKE', `"title" NOT LIKE $1`, ['%a%']],
  ['ILIKE', `"title" ILIKE $1`, ['delta']],
  ['array @> ARRAY[param]', `"tags" @> ARRAY[$1]`, ['a']],
  ['array @> ARRAY[param]::text[]', `"tags" @> ARRAY[$1]::text[]`, ['a']],
  ["array @> '{a}'", `"tags" @> '{a}'`, []],
  ['array && ARRAY[params]', `"tags" && ARRAY[$1, $2]`, ['a', 'c']],
  ['param = ANY(array)', `$1 = ANY("tags")`, ['b']],
  ['NOT (array @> ...)', `NOT ("tags" @> ARRAY[$1])`, ['a']],
  ["empty array: = '{}'", `"tags" = '{}'`, []],
  ['empty array: array_ndims IS NULL', `array_ndims("tags") IS NULL`, []],
  ['empty array: array_length', `array_length("tags", 1) IS NULL`, []],
  ["non-empty array: <> '{}'", `"tags" <> '{}'`, []],
  ['non-empty array: array_ndims IS NOT NULL', `array_ndims("tags") IS NOT NULL`, []],
  ["empty array OR other: = '{}' OR n", `"tags" = '{}' OR "n" = 1`, []],
  // Known bug in 1.8.1: fails with "cannot determine type of empty array". The compiler uses array_ndims.
  ["'{}' literal next to a subquery", `"tags" <> '{}' OR "orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = true)`, []],
  ['array_ndims next to a subquery', `array_ndims("tags") IS NOT NULL OR "orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = true)`, []],
  ['array_ndims IS NULL next to a subquery', `array_ndims("tags") IS NULL OR "orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = false)`, []],
  ['array ops combined', `"tags" @> ARRAY[$1] OR ("tags" && ARRAY[$2, $3] AND NOT ("tags" @> ARRAY[$4, $5]))`, ['c', 'a', 'b', 'a', 'b']],
  ['param = ANY(array) OR IN list', `$1 = ANY("tags") OR "title" IN ($2, $3)`, ['c', 'alpha', 'eps']],
  ['int compare inline', `"n" < 5`, []],
  ['int compare param', `"n" < $1`, ['5']],
  ['timestamp compare param', `"created" > $1`, ['2000-01-01T00:00:00.000Z']],
  ['now()', `"created" <= now()`, []],
  ['(subquery) IS NOT TRUE', `("orgId" IN (SELECT id FROM "ProbeOrg" WHERE archived = true)) IS NOT TRUE`, []],
  ['coalesce', `coalesce("n", 0) < 2`, []],
  ['constant true', `true`, []],
  ['constant false', `false`, []],
  ['6 subqueries with OR', [1, 2, 3, 4, 5, 6].map(member).join(' OR '), ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']],
]

async function viaElectric(where, params) {
  const url = new URL(`${ELECTRIC}/v1/shape`)
  url.searchParams.set('table', '"ProbeDoc"')
  url.searchParams.set('where', where)
  params.forEach((p, i) => url.searchParams.set(`params[${i + 1}]`, p))
  const ids = new Set()
  let offset = '-1'
  let handle
  for (let i = 0; i < 20; i++) {
    url.searchParams.set('offset', offset)
    if (handle) url.searchParams.set('handle', handle)
    const res = await fetch(url)
    if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 200) }
    handle = res.headers.get('electric-handle')
    offset = res.headers.get('electric-offset')
    for (const msg of await res.json()) {
      if (msg.headers?.operation === 'insert') ids.add(msg.value.id)
      if (msg.headers?.operation === 'delete') ids.delete(msg.value?.id)
    }
    if (res.headers.has('electric-up-to-date')) break
  }
  return { ok: true, ids: [...ids].sort() }
}

async function viaPostgres(where, params) {
  try {
    const res = await db.query(`SELECT id FROM "ProbeDoc" WHERE ${where}`, params)
    return res.rows.map((r) => r.id).sort()
  } catch (err) {
    return `pg error: ${err.message}`
  }
}

const rows = []
for (const [label, where, params] of probes) {
  const electric = await viaElectric(where, params)
  const expected = await viaPostgres(where, params)
  let verdict
  if (!electric.ok) verdict = `REJECTED ${electric.status} ${electric.error}`
  else if (JSON.stringify(electric.ids) === JSON.stringify(expected)) verdict = `ok [${electric.ids}]`
  else verdict = `WRONG ROWS electric=[${electric.ids}] postgres=${JSON.stringify(expected)}`
  rows.push([label, verdict])
}

const width = Math.max(...rows.map(([label]) => label.length))
for (const [label, verdict] of rows) console.log(label.padEnd(width), '|', verdict)
await db.end()
