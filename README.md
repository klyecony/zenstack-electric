# zenstack-electric

Sync data to the browser with [Electric](https://electric-sql.com), and let your [ZenStack](https://zenstack.dev) access policies decide which rows and columns each user gets.

Electric has no idea who is allowed to read what. Usually you end up writing that rule twice: once as `@@allow` in ZenStack, and again as a hand-written `where` for every shape. This package reads the policies from your generated ZenStack schema and turns them into Electric shape filters at runtime. Your schema stays plain ZenStack, with no extra attributes and no code generation.

```
Browser ── shapeOptions('Task') ──▶ your server ── table, columns, where + params ──▶ Electric ──▶ Postgres
                                    (electricHandler: policies → SQL)
```

- **Reading only.** Electric is read-only. Writes go through your own API and the ZenStack client, so its policies apply as usual. A recipe for optimistic writes is [below](#writing-and-optimistic-updates).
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
| 400 | invalid `select` or `filter` |
| 403 | `DENIED`: the policies grant this user no rows · `UNSUPPORTED`: the policy can't be translated yet |
| 404 | unknown model |

At startup the handler logs every model that cannot be synced, with the reason. Pass `onUnreadableModels` to handle that list yourself.

## Client

```ts
import { createElectricClient } from 'zenstack-electric/client'
import { ShapeStream, Shape } from '@electric-sql/client'
import { schema } from './zenstack/schema'

const electric = createElectricClient(schema) // default URL: /api/electric

// all tasks the user may read
const tasks = electric.shapeOptions('Task')

// two shapes on one table: team members' names, and my own full profile
const team = electric.shapeOptions('User', { select: { name: true } })
const me = electric.shapeOptions('User', { where: { id: myId } })

new Shape(new ShapeStream(team)).subscribe(({ rows }) => render(rows))
```

`shapeOptions` returns options for Electric's `ShapeStream`. Rows arrive with field names rather than `@map` column names, `DateTime` values become `Date`, and the row type follows your schema and `select`.

- **`select`**: the fields to sync. The id fields are always added. If you leave it out, you get every readable field.
- **`where`**: equality, `null`, `{ equals }` or `{ in: [...] }` on the model's own fields. Several fields are AND-ed together.

Every distinct combination of model, `select`, `where` and user is a separate shape in Electric. A few broad shapes, filtered locally, are usually cheaper than many narrow ones.

### With TanStack DB

```ts
import { createCollection } from '@tanstack/db'
import { electricCollectionOptions } from '@tanstack/electric-db-collection'

export const taskCollection = createCollection(
  electricCollectionOptions({
    id: 'tasks',
    getKey: (task) => task.id,
    shapeOptions: electric.shapeOptions('Task'),
  }),
)
```

## What gets synced

| | Comes from |
|---|---|
| Table | the model, `@@map`, `@@schema` |
| Columns | all scalar fields except `@omit`, named via `@map` |
| Rows | `@@allow` / `@@deny` rules for `read` or `all` |

A model without any read rule is denied, just as in ZenStack.

### Supported policy expressions

- `auth() == null`, `auth() != null`, `auth() == this`, `auth() == relation`
- `auth().field` compared to fields or literals, including nested values on the auth object (`auth().team.id`)
- field comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`) with literals, `null` and other fields of the same model
- to-one relations at any depth (`project.owner.teamId == auth().teamId`), which become `IN (SELECT …)` subqueries
- boolean fields as conditions (`published`, `!archived`)
- `field in ['a', 'b']`
- `&&`, `||`, `!`

Anything that only depends on `auth()` is evaluated per request and folded away, so `@@deny('all', auth() == null)` costs nothing for signed-in users.

### Not supported yet

These make the model unavailable for syncing, with a reason at startup:

- collection predicates on to-many relations (`posts?[…]`, `![…]`, `^[…]`)
- `check()` and functions such as `contains`, `startsWith`, `now()`
- polymorphic models (`@@delegate`), views, compound foreign keys
- field-level read policies (`@allow('read', …)` on a field): such fields can't be selected, and a shape on that model needs an explicit `select` without them

One case is only refused per request. When a condition must match rows whose related row is missing, through a relation whose foreign key sits on the other side (e.g. `lead.userId == auth().id` for an anonymous user), that request gets a 403.

## Writing and optimistic updates

This package doesn't handle writes. Write through your own API with the ZenStack client, and Electric will deliver the change to every shape that contains the row.

For optimistic updates, for example with TanStack DB, your API has to return the Postgres transaction id so the client knows when its change has come back through Electric. Read it inside the same transaction. Go through the query builder, because the policy plugin rejects raw SQL:

```ts
import { sql } from 'kysely'

const txid = await db.$transaction(async (tx) => {
  await tx.task.create({ data })
  const row = await tx.$qb
    .selectNoFrom(sql<string>`pg_current_xact_id()::xid::text`.as('txid'))
    .executeTakeFirstOrThrow()
  return Number(row.txid) // ::xid gives the 32-bit id Electric reports
})
```

```ts
electricCollectionOptions({
  // …
  onInsert: async ({ transaction }) => {
    const { txid } = await api.createTask(transaction.mutations[0].modified)
    return { txid }
  },
})
```

## Operating notes

- **Sign-out:** synced rows stay in memory (or IndexedDB, if you persist them). Clear your collections or reload the page when the user changes.
- **`ELECTRIC_DB_POOL_SIZE`:** the default is 20 connections, which is more than many small managed Postgres plans allow.
- **`ELECTRIC_REPLICATION_STREAM_ID`:** use a unique one per project. Replication slots are shared across the whole Postgres cluster.
- **Subqueries:** relation-based policies become `IN (SELECT …)` subqueries in the shape filter. Electric 1.8 accepts these without a feature flag.

## Core API

`createReadAccess(schema)` is the translation layer on its own, with no HTTP and no Electric client involved:

```ts
import { createReadAccess } from 'zenstack-electric'

const access = createReadAccess(schema)
access.report // [{ model: 'Folder', readable: false, reason: '…' }, …]
access.resolve('Task', { id: 'u1' }, { select: ['title'] })
// { table: 'tasks', columns: ['id', 'title'],
//   where: '"project_id" IN (SELECT "id" FROM "Project" WHERE "ownerId" = $1)', params: ['u1'] }
```

## License

MIT
