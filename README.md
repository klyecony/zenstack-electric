# zenstack-electric

Sync data to the browser with [Electric](https://electric-sql.com), and let your [ZenStack](https://zenstack.dev) access policies decide which rows and columns each user gets.

Electric has no idea who is allowed to read what. Usually you end up writing that rule twice: once as `@@allow` in ZenStack, and again as a hand-written `where` for every shape. This package reads the policies from your generated ZenStack schema and turns them into Electric shape filters at runtime. Your schema stays plain ZenStack, with no extra attributes and no code generation.

```
Browser ── shapeOptions('Task') ──▶ your server ── table, columns, where + params ──▶ Electric ──▶ Postgres
                                    (electricHandler: policies → SQL)
```

- **Electric reads, ZenStack writes.** Electric is read-only. Writes go through your API and the ZenStack client, so its policies apply as usual. With TanStack DB, the [adapter](#with-tanstack-db) does both: collections that read through Electric and write through ZenStack, with optimistic updates.
- **Shapes live in your code.** A shape is a long-running query: pick a model and optionally `select` and `where`, the same way you would with `findMany`. The policy is always AND-ed on top, so a shape can never show more than the policy allows.
- **Fails closed.** A policy the compiler can't translate makes that model unavailable for syncing, with a clear reason. It never falls back to a guessed filter.
- **Matches ZenStack exactly.** The filters reproduce ZenStack's SQL semantics, including NULL handling and how `@@deny` rules combine. The test suite checks this against ZenStack's policy plugin on a real Postgres.

Requires ZenStack v3 with `@zenstackhq/plugin-policy`, PostgreSQL, and Electric 1.x.

## Install

```sh
npm install zenstack-electric @electric-sql/client
```

## Server

`electricHandler` is a web-standard `(Request) => Promise<Response>`. It needs your generated schema and a way to get the current user:

```ts
import { electricHandler } from 'zenstack-electric/server'
import { schema } from './zenstack/schema'

const electric = electricHandler({
  schema,
  // whatever `auth()` should be in your policies, or null for anonymous users
  getAuth: async (request) => (await getSession(request))?.user ?? null,
})

// Hono
app.get('/api/electric', (c) => electric(c.req.raw))
```

`ELECTRIC_URL` and `ELECTRIC_SECRET` are read from the environment. You can also pass `electricUrl` and `electricSecret`.

The server doesn't need a database connection. It only uses the schema, and Electric runs the generated subqueries itself.

For each request the handler:

1. calls `getAuth`, compiles the model's read policy for that user, and validates `select` and `where`,
2. sets `table`, `columns`, `where`, `params` and `secret` itself, and forwards only Electric's protocol parameters (`offset`, `handle`, `live`, `cursor`, …) from the client,
3. returns Electric's response with `cache-control: private, no-store` and `Vary: Cookie, Authorization`, and without Electric's `access-control-allow-origin: *`. Shapes are per user, so a shared cache must never serve them to someone else. Which origins may read the route is up to your CORS setup; Electric's `access-control-expose-headers` is kept, so a client on another origin can read `electric-handle`, `electric-offset` and the other protocol headers.

| Status | Meaning |
|---|---|
| 400 | invalid `select`, `filter` or `part` |
| 403 | `DENIED`: the policies grant this user no rows · `UNSUPPORTED`: the policy can't be translated |
| 404 | unknown model |

`DENIED` is only returned for a model's own table. The other [parts of a model](#models-that-need-several-shapes) are served as an empty shape when the user may not read them, because their fields are then simply missing.

At startup the handler logs every model that cannot be synced, with the reason. Pass `onUnreadableModels` to handle that list yourself.

### Rules for callers that never read shapes

Some `auth()` fields are never set when shapes are read, e.g. an `agent` for an app acting for a user, which goes through the ORM instead. Declare them, and rules that only apply with them set drop out while compiling: the rest of such a rule then need not be translatable.

```ts
electricHandler({ schema, getAuth, absentAuthFields: ['agent'] })
```

```zmodel
// refused without the option (a field as the argument of has()), readable with it
@@deny('read', auth().agent != null && has(template.hiddenKeys, key))
```

The fields are `null` while compiling, `false && …` and `true || …` are decided there. A request whose `auth()` has one of them set is refused with `DENIED`, so a wrong `getAuth` gets no rows instead of too many. `createReadAccess(schema, { absentAuthFields })` takes the same option.

## Client

```ts
import { createElectricClient } from 'zenstack-electric/client'
import { ShapeStream, Shape } from '@electric-sql/client'
import { schema } from './zenstack/schema'

const electric = createElectricClient(schema) // default URL: /api/electric

// all tasks the user may read
const [tasks] = electric.shapeOptions('Task')

// two shapes on one table: team members' names, and my own full profile
const [team] = electric.shapeOptions('User', { select: { name: true } })
const [me] = electric.shapeOptions('User', { where: { id: myId } })

new Shape(new ShapeStream(team.options)).subscribe(({ rows }) => render(rows))
```

`shapeOptions` always returns a list of shapes. For most models it has one entry. Each entry has `options` for Electric's `ShapeStream`. Rows arrive with field names rather than `@map` column names, `DateTime` values become `Date`, list fields that are NULL in the database become `[]`, and the row type follows your schema and `select`.

- **`select`**: the fields to sync. The id fields are always added. If you leave it out, you get every readable field.
- **`where`**: equality, `null`, `{ equals }` or `{ in: [...] }` on the model's fields. Several fields are AND-ed together.

Every distinct combination of model, `select`, `where` and user is a separate shape in Electric. A few broad shapes, filtered locally, are usually cheaper than many narrow ones.

### With TanStack DB

`zenstack-electric/tanstack-db` makes the options of a [TanStack DB](https://tanstack.com/db) collection from a model name. The id, the key (from the `@id` fields), the shapes and the write handlers all come from the schema:

```sh
npm install @tanstack/db @tanstack/electric-db-collection
```

```ts
import { createCollection } from '@tanstack/db'
import { createElectricClient } from 'zenstack-electric/client'
import { createCollectionOptions } from 'zenstack-electric/tanstack-db'

const electric = createElectricClient(schema)
const synced = createCollectionOptions(electric)

export const taskCollection = createCollection(synced('Task'))
export const teamCollection = createCollection(synced('User', { select: { name: true } }))
export const projectTasks = createCollection(synced('Task', { where: { projectId: 'p1' } }))
```

Rows are typed from the schema and the `select`. Reading works with the shape route alone. For writing, see [Writing and optimistic updates](#writing-and-optimistic-updates).

Models that need several shapes are one collection too: `synced('Video')` opens every part and holds the joined rows, as ZenStack's `findMany` returns them.

### Models that need several shapes

An Electric shape is one table with one row filter. Two things in a ZenStack schema don't fit into that, and `shapeOptions` returns more than one entry for them:

- **Field-level read policies** (`secret String @allow('read', auth().id == ownerId)`). ZenStack keeps the row and returns `null` for the field where the rule fails. Such a field gets a shape of its own, holding the id and the field, filtered by the model's policy and the field's.
- **Polymorphic models** (`Video extends Asset`). A video is stored in two tables with the same id. Each table is a shape, filtered by the policy of its own model, just as ZenStack filters each side of its join.

```ts
const parts = electric.shapeOptions('Video')
parts.map((p) => [p.name, p.kind])
// [['Video', 'root'], ['Asset', 'base'], ['Asset.note', 'field']]
```

| `kind` | Holds | Where the user may not read it |
|---|---|---|
| `root` | the model's own table; its rows decide which rows exist | the row is not there |
| `base` | a base model's table: the inherited fields | the fields are `null` |
| `sub` | a sub model's table, when you read the base model | the fields are left out |
| `field` | one field with a field-level policy | the field is `null` |

The [TanStack DB adapter](#with-tanstack-db) handles this for you. Without it, open every entry and join the rows on the id with `mergeShapeRows`. The result is what ZenStack's `findMany` returns for that user:

```ts
import { mergeShapeRows } from 'zenstack-electric/client'

const collections = parts.map((part) =>
  createCollection(electricCollectionOptions({ id: part.name, getKey: (row) => row.id, shapeOptions: part.options })),
)

// whenever one of them changes:
const videos = mergeShapeRows(parts, collections.map((c) => c.toArray))
```

With `select`, only the entries that deliver a selected field are returned. Reading `Asset` with `select: { public: true }` is a single shape again.

The parts update independently. For a moment after a change, a row can show the new value of one part and the old value of another.

### Rows that leave a shape

When a policy goes through a relation (`auth().id == project.ownerId`), a row can lose its place in a shape without being touched itself, for example when the project changes its owner. Electric reports this as a `move-out` event with a tag pattern rather than as a `delete` for each row, and the client has to remove the matching rows.

- **TanStack DB's Electric collection handles this.** Rows disappear live.
- **Electric's own `Shape` class ignores `move-out` events.** Such rows stay in `shape.rows` until the stream is restarted. If you use `ShapeStream` directly with relation-based policies, handle messages with `headers.event === 'move-out'` yourself.

Rows that enter a shape arrive as normal inserts in both cases. Policies that only use the row's own columns are not affected.

## What gets synced

| | Comes from |
|---|---|
| Table | the model, `@@map`, `@@schema`; for polymorphic models also the tables of base and sub models |
| Columns | all scalar fields except `@omit`, named via `@map` |
| Rows | `@@allow` / `@@deny` rules for `read` or `all` |
| Single values | `@allow` / `@deny` on a field, for `read` or `all` |

A model without any read rule is denied, just as in ZenStack.

### Supported policy expressions

- `auth() == null`, `auth() != null`, `auth() == this`, `auth() == relation`
- `auth().field` compared to fields or literals, including nested values on the auth object (`auth().team.id`)
- field comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`) with literals, `null` and other fields of the same model
- to-one relations at any depth (`project.owner.teamId == auth().teamId`), which become `IN (SELECT …)` subqueries
- boolean fields as conditions (`published`, `!archived`)
- `field in ['a', 'b']`, `field in auth().list`, `auth().id in listField`
- enum fields with `==`, `!=` and `in` (compared as text, because Electric can't compare enums directly)
- `&&`, `||`, `!`
- collection predicates on relations: `members?[…]` (some), `members![…]` (all), `members^[…]` (none), also nested, behind to-one relations (`org.members?[…]`), with bindings (`members?[m, m.role == 'admin']`) and through implicit many-to-many relations
- collection predicates on the auth object: `auth().memberships?[orgId == this.orgId]`
- `check(relation)` and `check(relation, 'update')`
- `contains`, `startsWith`, `endsWith` (with the case-insensitive flag), `has`, `hasSome`, `hasEvery`, `isEmpty`, `currentModel()`, `currentOperation()`
- compound ids and compound foreign keys
- comparing a field with a field one relation away: `authorId == org.ownerId`
- inside `?[…]` and `^[…]`, comparing with the row itself: `members?[userId == this.ownerId && role == 'admin']`

Anything that only depends on `auth()` is evaluated per request and folded away, so `@@deny('all', auth() == null)` costs nothing for signed-in users.

`isEmpty(list)` behaves as it does in ZenStack on Postgres, where it never becomes true for an empty list (it compares `array_length(list, 1)`, which is NULL then). `!isEmpty(list)` works as expected.

### Not supported

These make the model unavailable for syncing, with a reason at startup.

Electric cannot express them:

- **`now()`**: a shape is fixed when it is created, so a rule like `expiresAt > now()` could never remove a row as time passes. Mark expired rows from a job instead, and let the policy check that mark.
- **Comparing with the row itself inside a collection predicate, other than as `field == this.x` joined with `&&`**: for example `items?[size > this.limit]`, `items?[a == 1 || ownerId == this.ownerId]`, the same inside `![…]`, or from a nested predicate. This would need correlated subqueries.
- **Comparing two fields more than one relation apart** (`ownerId == branch.tree.ownerId`), or with `<`, `>` across a relation.
- **A field as the search value** of `contains`, `startsWith`, `endsWith`.
- **Computed fields** in policies, and **views**.
- **A field-level policy on an id field**: Electric needs the primary key in every shape.

## Writing and optimistic updates

Electric delivers every write to every shape that contains the row, whoever made it. For optimistic updates, the client also has to know when its own write has come back, so it can drop the optimistic row at the right moment. That takes the Postgres transaction id of the write.

**Server.** Serve ZenStack's CRUD API (`RPCApiHandler`) as usual, and install `electricTxid` on the client of each request. It reads the transaction id inside the mutation's own transaction and hands it to you; put it in the `electric-txid` header:

```ts
import { electricTxid, TXID_HEADER } from 'zenstack-electric/plugin'

// Express, with ZenStack's middleware
app.use(
  '/api/model',
  ZenStackMiddleware({
    apiHandler: new RPCApiHandler({ schema }),
    getClient: (req, res) =>
      db.$setAuth(userOf(req)).$use(electricTxid((txid) => res.setHeader(TXID_HEADER, String(txid)))),
  }),
)
```

When the API is on another origin than the page, add `electric-txid` to your CORS `exposedHeaders`.

**Client.** Collections made with `createCollectionOptions` write through that API:

```ts
const synced = createCollectionOptions(electric) // API at /api/model, next to the shape route
// or: createCollectionOptions(electric, { modelUrl: 'https://api.example.com/api/model' })

taskCollection.insert({ id: crypto.randomUUID(), projectId, title: 'New', createdAt: new Date() })
taskCollection.update(id, (task) => { task.title = 'Renamed' })
taskCollection.delete(id)
```

- The change shows up at once. One TanStack DB transaction is sent as one ZenStack transaction (`$transaction/sequential`), also when it touches several collections made by the same `createCollectionOptions`.
- It counts as saved once Electric has delivered that transaction. When the policies reject it, TanStack DB rolls it back.
- Writes go out one after the other, in the order they were made.
- `headers` and `fetchClient` of the Electric client are used for writes too.
- For a polymorphic model, pass the discriminator (`kind: 'Video'`) in the row you insert, so the optimistic row is complete. It is not sent; ZenStack sets it.

Without TanStack DB, read the id the same way and wait for it in your own client: `electricTxid` works with any API that runs on the ZenStack client.

## Operating notes

- **Sign-out:** synced rows stay in memory (or IndexedDB, if you persist them). Clear your collections or reload the page when the user changes.
- **`ELECTRIC_DB_POOL_SIZE`:** the default is 20 connections, which is more than many small managed Postgres plans allow.
- **`ELECTRIC_REPLICATION_STREAM_ID`:** use a unique one per project. Replication slots are shared across the whole Postgres cluster.
- **Subqueries:** relation-based policies become `IN (SELECT …)` subqueries in the shape filter. This is tested against Electric 1.8.1, which needs no feature flag for them.
- **Electric version:** the generated filters work around two bugs found in Electric 1.8.1 (the column order of multi-column `IN (SELECT …)`, and `'{}'` literals next to a subquery). `npm run electric:probe` in this repo shows what a given Electric version accepts.
- **Implicit many-to-many relations:** policies read the join table (`_AToB`), so it has to exist under the name ZenStack and Prisma give it.

## Core API

`createReadAccess(schema)` is the translation layer on its own, with no HTTP and no Electric client involved:

```ts
import { createReadAccess } from 'zenstack-electric'

const access = createReadAccess(schema)
access.report // [{ model: 'Timed', readable: false, reason: 'now() cannot be supported: …' }, …]
access.resolve('Task', { id: 'u1' }, { select: ['title'] })
// { table: 'tasks', columns: ['id', 'title'],
//   where: '"project_id" IN (SELECT "id" FROM "Project" WHERE "ownerId" = $1)', params: ['u1'] }

access.parts('Video') // the shapes a model is read as: [{ name: 'Video', kind: 'root', … }, { name: 'Asset', kind: 'base', … }]
access.resolve('Video', { id: 'u1' }, { part: 'Asset' }) // table, columns and filter of one of them
```

## Development

```sh
npm test                 # unit tests, and filters compared with ZenStack on PGlite (no Docker)
npm run electric:up      # Postgres and Electric in Docker (ports 54329 and 30019)
npm run test:electric    # shapes through the handler and a real Electric, compared with ZenStack; live moves
npm run electric:probe   # which `where` forms this Electric version accepts
npm run electric:down
npm run test:mutations   # plants bugs in the compiler and checks that the comparison with ZenStack catches each one
```

Every policy construct has a model in `test/fixtures/schema.zmodel`. Both test suites compare the rows of each model, for six users, with what ZenStack's `findMany` returns. When you add a construct, add a rule and data for it there, and a planted bug in `test/mutations.mjs` that only that data can catch.

The test database lives in memory. After changing `test/fixtures/schema.zmodel`, run `npm run generate` and restart the stack with `electric:down` and `electric:up`.

`dist` is committed, so run `npm run build` before pushing.

## License

MIT
