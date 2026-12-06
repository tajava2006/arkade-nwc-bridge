import { afterAll, describe, expect, test } from 'bun:test'
import { createWebApp, type WebServerDeps } from '../../src/web/server'
import { createRouter, type HttpMethod } from '../../src/web/router'

// The portable router must dispatch the real route table exactly as Bun's
// native `routes` did (APP_DESIGN.md §6.1). Rather than restate Bun's rules,
// run both on the same table and compare every answer.

// Building the app runs no handler, so the deps can be inert.
const app = createWebApp({
  cfg: { network: 'bitcoin', arkServerUrl: '', esploraUrls: [], httpBind: '127.0.0.1', httpPort: 0 },
  db: {} as never,
  state: { current: { mode: 'setup' } },
  sseHub: {} as never,
  outbox: {} as never,
  bootReady: async () => {},
  serverOverrides: () => ({}),
} satisfies WebServerDeps)

const METHODS: HttpMethod[] = ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']

// Each handler answers with which route it is and what params it saw.
const probe = (key: string) => (req: Request & { params?: Record<string, string> }) =>
  new Response(JSON.stringify({ key, params: { ...req.params } }), {
    headers: { 'x-route': key, 'x-params': encodeURIComponent(JSON.stringify({ ...req.params })) },
  })
const probeTable: Record<string, Partial<Record<HttpMethod, ReturnType<typeof probe>>>> = {}
for (const [key, methods] of Object.entries(app.routes)) {
  probeTable[key] = Object.fromEntries(Object.keys(methods).map((m) => [m, probe(key)]))
}
const notFound = (): Response => new Response('Not Found', { status: 404 })

const native = Bun.serve({ port: 0, routes: probeTable as never, fetch: notFound })
const router = createRouter(probeTable, notFound)
const ours = Bun.serve({ port: 0, fetch: router.fetch })
afterAll(() => {
  native.stop(true)
  ours.stop(true)
})

// Paths to try: every route with its params filled in, plus each param filled
// with every literal that appears at the same depth elsewhere (that is where
// static-vs-param precedence decides), plus encoded and malformed shapes.
function candidatePaths(): string[] {
  const keys = Object.keys(app.routes)
  const literalsAt = new Map<string, Set<string>>()
  for (const key of keys) {
    const parts = key.split('/')
    parts.forEach((p, i) => {
      if (p.startsWith(':')) return
      const at = `${parts.length}:${i}`
      if (!literalsAt.has(at)) literalsAt.set(at, new Set())
      literalsAt.get(at)!.add(p)
    })
  }
  const out = new Set<string>()
  for (const key of keys) {
    const parts = key.split('/')
    const fill = (value: (i: number) => string): string =>
      parts.map((p, i) => (p.startsWith(':') ? value(i) : p)).join('/')
    out.add(fill((i) => `p${i}`))
    out.add(fill(() => 'a%2Fb'))
    out.add(fill(() => 'a%20b'))
    out.add(fill(() => '%E2%9C%93'))
    out.add(`${fill((i) => `p${i}`)}/`)
    parts.forEach((p, i) => {
      if (!p.startsWith(':')) return
      for (const lit of literalsAt.get(`${parts.length}:${i}`) ?? []) {
        out.add(fill((j) => (j === i ? lit : `p${j}`)))
      }
    })
  }
  for (const extra of ['/', '/nope', '/SETUP', '/setup?x=1', '/exit//1', '/connections/', '/exit/a/b/c/d/e/f']) {
    out.add(extra)
  }
  return [...out]
}

async function answer(base: string, method: string, path: string): Promise<string> {
  const res = await fetch(base + path, { method, redirect: 'manual' })
  const body = method === 'HEAD' ? '' : await res.text()
  return `${res.status} ${res.headers.get('x-route') ?? '-'} ${res.headers.get('x-params') ?? '-'} ${body}`
}

describe('router: same dispatch as Bun.serve routes', () => {
  test('every route, every method, precedence and encoding cases', async () => {
    const paths = candidatePaths()
    const mismatches: string[] = []
    for (const path of paths) {
      for (const method of METHODS) {
        const [a, b] = await Promise.all([
          answer(`http://127.0.0.1:${native.port}`, method, path),
          answer(`http://127.0.0.1:${ours.port}`, method, path),
        ])
        if (a !== b) mismatches.push(`${method} ${path}\n  bun:  ${a}\n  ours: ${b}`)
      }
    }
    expect(mismatches).toEqual([])
    expect(paths.length).toBeGreaterThan(Object.keys(app.routes).length * 2)
  })

  test('the precedence cases this table depends on', () => {
    const at = (m: string, p: string): string | undefined => router.match(m, p)?.key
    expect(at('GET', '/connections/new')).toBe('/connections/new')
    expect(at('GET', '/connections/7')).toBe('/connections/:id')
    expect(at('POST', '/exit/dest/verify')).toBe('/exit/dest/verify')
    expect(at('POST', '/exit/dest/clear')).toBe('/exit/dest/clear')
    // Per method: /exit/dest/verify has no GET, so GET falls to the param route.
    expect(at('GET', '/exit/dest/verify')).toBe('/exit/:txid/:vout')
    expect(router.match('GET', '/exit/a%2Fb/3')?.params).toEqual({ txid: 'a/b', vout: '3' })
  })
})
