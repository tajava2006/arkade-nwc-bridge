// The route table → fetch(Request). Both hosts dispatch through this
// (APP_DESIGN.md §6.1): Bun serves `fetch`, the Android worker calls it with
// requests that arrive over a message port. It reproduces what Bun.serve's
// native `routes` did for this table — test/unit/router.test.ts runs the real
// table through both and compares:
//
//  - Matching is per method. A path whose static route lacks the method can
//    still land on a param route that has it: GET /exit/dest/verify is
//    /exit/:txid/:vout, because /exit/dest/verify only has POST.
//  - HEAD uses the GET handler (the HTTP server drops the body).
//  - Static beats param; between param routes, the one that stays static
//    longer wins.
//  - Params are percent-decoded per segment, so %2F stays inside one param;
//    an empty segment never matches a param. No trailing-slash or case folding.
//  - Matching reads the parsed URL's pathname. Bun's native router read the
//    raw request target; the two differ only for dot-segments and fragments,
//    which browsers resolve before sending.

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS'

type ParamKeys<P extends string> = P extends `${string}:${infer K}/${infer Rest}`
  ? K | ParamKeys<`/${Rest}`>
  : P extends `${string}:${infer K}`
    ? K
    : never

export type RouteRequest<P extends string> = Request & { params: { [K in ParamKeys<P>]: string } }
export type RouteHandler<P extends string> = (req: RouteRequest<P>) => Response | Promise<Response>
export type MethodHandlers<P extends string> = Partial<Record<HttpMethod, RouteHandler<P>>>
export type RouteTable<T> = { [P in keyof T & string]: MethodHandlers<P> }

/** Identity, for inference: each handler's `req.params` is typed from its path. */
export function defineRoutes<T extends Record<string, unknown>>(table: RouteTable<T>): RouteTable<T> {
  return table
}

type AnyHandler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>
type AnyHandlers = Partial<Record<HttpMethod, AnyHandler>>

interface ParamRoute {
  key: string
  /** A string is a literal segment; null is a param, named in `names`. */
  segments: (string | null)[]
  names: string[]
  handlers: AnyHandlers
}

export interface RouteMatch {
  key: string
  handler: AnyHandler
  params: Record<string, string>
}

export interface Router {
  match(method: string, pathname: string): RouteMatch | null
  fetch(req: Request): Response | Promise<Response>
}

const pick = (handlers: AnyHandlers, method: string): AnyHandler | undefined =>
  handlers[method as HttpMethod] ?? (method === 'HEAD' ? handlers.GET : undefined)

// A malformed escape (%E0%A4%A) is passed through raw rather than failing the
// request; Bun substituted U+FFFD there. Only hand-made URLs hit this, and the
// handlers treat both forms as "no such thing".
const decodeSegment = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function createRouter<T>(table: RouteTable<T>, notFound: (req: Request) => Response): Router {
  const statics = new Map<string, AnyHandlers>()
  const params: ParamRoute[] = []
  for (const [key, handlers] of Object.entries(table) as [string, AnyHandlers][]) {
    if (!key.includes('/:')) {
      statics.set(key, handlers)
      continue
    }
    const parts = key.split('/')
    params.push({
      key,
      segments: parts.map((p) => (p.startsWith(':') ? null : p)),
      names: parts.filter((p) => p.startsWith(':')).map((p) => p.slice(1)),
      handlers,
    })
  }
  // Literal-before-param, segment by segment. Routes of different lengths
  // never compete (no wildcards), so this only orders the ones that could.
  params.sort((a, b) => {
    const n = Math.min(a.segments.length, b.segments.length)
    for (let i = 0; i < n; i++) {
      const ka = a.segments[i] === null ? 1 : 0
      const kb = b.segments[i] === null ? 1 : 0
      if (ka !== kb) return ka - kb
    }
    return 0
  })

  const match = (method: string, pathname: string): RouteMatch | null => {
    const exact = statics.get(pathname)
    const exactHandler = exact && pick(exact, method)
    if (exactHandler) return { key: pathname, handler: exactHandler, params: {} }

    const parts = pathname.split('/')
    for (const route of params) {
      if (route.segments.length !== parts.length) continue
      const handler = pick(route.handlers, method)
      if (!handler) continue
      const values: string[] = []
      let ok = true
      for (let i = 0; i < parts.length; i++) {
        const want = route.segments[i]
        const got = parts[i]!
        if (want === null) {
          if (got === '') {
            ok = false
            break
          }
          values.push(decodeSegment(got))
        } else if (want !== got) {
          ok = false
          break
        }
      }
      if (!ok) continue
      const out: Record<string, string> = {}
      route.names.forEach((name, i) => {
        out[name] = values[i]!
      })
      return { key: route.key, handler, params: out }
    }
    return null
  }

  return {
    match,
    fetch(req) {
      const m = match(req.method, new URL(req.url).pathname)
      if (!m) return notFound(req)
      return m.handler(Object.assign(req, { params: m.params }))
    },
  }
}

/**
 * 303 with the Location exactly as given. Response.redirect would do on Bun,
 * but the spec resolves its URL against the current base — in the Android
 * worker that is the worker script's own origin, not the UI's loopback one.
 */
export const seeOther = (location: string): Response =>
  new Response(null, { status: 303, headers: { location } })
