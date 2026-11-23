import type { SchemaDef } from '@zenstackhq/schema'
import { AccessError } from '../core/errors.js'
import { createReadAccess, type ModelReport, type ShapeRequest } from '../core/read-access.js'

export type ElectricHandlerOptions = {
  /** The generated ZenStack schema (`schema.ts`). */
  schema: SchemaDef
  /**
   * Returns the current user as ZenStack's `auth()` sees it, or null/undefined
   * when nobody is signed in. Policies may use any field of it.
   */
  getAuth: (request: Request) => unknown | Promise<unknown>
  /**
   * Fields of `auth()` that `getAuth` never returns, e.g. `['agent']` when
   * apps acting for a user never read shapes. Rules that only apply with them
   * set drop out, so they need not be translatable (see `CompilerOptions`).
   */
  absentAuthFields?: readonly string[]
  /** Electric base URL. Default: `ELECTRIC_URL`. `/v1/shape` is appended when missing. */
  electricUrl?: string
  /** Electric secret. Default: `ELECTRIC_SECRET`. */
  electricSecret?: string
  /** Called once at startup with models that cannot be synced. Default: console.warn. */
  onUnreadableModels?: (models: Extract<ModelReport, { readable: false }>[]) => void
  /** Custom fetch, e.g. for tests. */
  fetch?: typeof fetch
}

/** Query parameters of Electric's protocol that the client may set. */
const PROTOCOL_PARAMS = new Set([
  'offset',
  'handle',
  'live',
  'cursor',
  'live_sse',
  'experimental_live_sse',
  'expired_handle',
  'log',
  'cache-buster',
])
// Not forwarded: `subset__*` (on-demand subsets). Electric evaluates them as SQL,
// so a client could probe other tables through subqueries.

/**
 * Response headers that must not be passed through. Which origins may read a
 * shape is the app's CORS decision; `access-control-expose-headers` stays, so a
 * cross-origin client can read `electric-handle`, `electric-offset`, ….
 */
const DROP_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'cache-control',
  'vary',
])

/**
 * Shape route in front of Electric, as a web-standard handler.
 *
 * The client sends only `model`, optional `part` (see `shapeParts`), optional
 * `select` (comma-separated fields) and optional `filter` (JSON, see
 * `ShapeWhere`), plus Electric's protocol parameters. Table, columns, row
 * filter and secret are always set here, from the schema and the user's
 * policies.
 */
export function electricHandler(options: ElectricHandlerOptions): (request: Request) => Promise<Response> {
  const access = createReadAccess(options.schema, { absentAuthFields: options.absentAuthFields ?? [] })
  const unreadable = access.report.filter((r): r is Extract<ModelReport, { readable: false }> => !r.readable)
  if (unreadable.length > 0) {
    ;(options.onUnreadableModels ?? defaultWarn)(unreadable)
  }

  const doFetch = options.fetch ?? fetch

  return async (request) => {
    if (request.method !== 'GET') return json(405, { error: 'Only GET is supported' })

    const url = new URL(request.url)
    const model = url.searchParams.get('model')
    if (!model) return json(400, { error: 'Missing "model" parameter' })

    let shapeRequest: ShapeRequest
    try {
      shapeRequest = readShapeRequest(url.searchParams)
    } catch (err) {
      return json(400, { error: (err as Error).message })
    }

    let resolved
    try {
      const auth = await options.getAuth(request)
      resolved = access.resolve(model, auth, shapeRequest)
    } catch (err) {
      if (err instanceof AccessError) return json(STATUS[err.code], { error: err.message, code: err.code })
      throw err
    }

    const electricUrl = shapeUrl(options.electricUrl ?? env('ELECTRIC_URL'))
    for (const [key, value] of url.searchParams) {
      if (PROTOCOL_PARAMS.has(key)) electricUrl.searchParams.append(key, value)
    }
    electricUrl.searchParams.set('table', resolved.table)
    electricUrl.searchParams.set('columns', resolved.columns.map(columnParam).join(','))
    if (resolved.where) electricUrl.searchParams.set('where', resolved.where)
    resolved.params.forEach((value, i) => electricUrl.searchParams.set(`params[${i + 1}]`, value))
    const secret = options.electricSecret ?? env('ELECTRIC_SECRET')
    if (secret) electricUrl.searchParams.set('secret', secret)

    const headers = new Headers()
    const ifNoneMatch = request.headers.get('if-none-match')
    if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch)

    let upstream: Response
    try {
      upstream = await doFetch(electricUrl, { headers, signal: request.signal })
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return new Response(null, { status: 499 })
      return json(502, { error: 'Electric is not reachable' })
    }

    const out = new Headers()
    upstream.headers.forEach((value, key) => {
      if (!DROP_HEADERS.has(key.toLowerCase())) out.set(key, value)
    })
    // Shapes are per user: never let a shared cache serve them to someone else.
    out.set('cache-control', 'private, no-store')
    out.set('vary', 'Cookie, Authorization')

    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out })
  }
}

const STATUS: Record<AccessError['code'], number> = {
  NOT_FOUND: 404,
  DENIED: 403,
  UNSUPPORTED: 403,
  BAD_REQUEST: 400,
}

function readShapeRequest(params: URLSearchParams): ShapeRequest {
  const request: ShapeRequest = {}
  const part = params.get('part')
  if (part) request.part = part
  const select = params.get('select')
  if (select) request.select = select.split(',').map((s) => s.trim()).filter(Boolean)
  const filter = params.get('filter')
  if (filter) {
    try {
      request.where = JSON.parse(filter)
    } catch {
      throw new Error('"filter" must be JSON')
    }
  }
  return request
}

function shapeUrl(base: string | undefined): URL {
  if (!base) throw new Error('Electric URL missing: set ELECTRIC_URL or pass electricUrl')
  const url = new URL(base)
  if (!url.pathname.endsWith('/v1/shape')) url.pathname = url.pathname.replace(/\/$/, '') + '/v1/shape'
  return url
}

/** Electric expects quoted identifiers in `columns` when they are not lower-case. */
function columnParam(column: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(column) ? column : `"${column.replace(/"/g, '""')}"`
}

/** Environment variable, where the runtime has `process.env` (Node, Bun, Deno); undefined elsewhere. */
function env(name: string): string | undefined {
  const runtime = globalThis as { process?: { env?: Record<string, string | undefined> } }
  return runtime.process?.env?.[name]
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  })
}

function defaultWarn(models: Extract<ModelReport, { readable: false }>[]): void {
  console.warn(
    `[zenstack-electric] ${models.length} model(s) cannot be synced:\n` +
      models.map((m) => `  - ${m.model}: ${m.reason}`).join('\n'),
  )
}
