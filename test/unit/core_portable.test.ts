import { describe, expect, test } from 'bun:test'
import { builtinModules } from 'node:module'

// The core runs unchanged in the Android WebView worker (APP_DESIGN.md §4.2),
// so nothing reachable from createBridge may import a Bun or Node builtin.
// A browser build won't say so on its own: it fails on `bun:*`, but swaps
// `node:fs` / `node:crypto` for polyfills without a word (a stray
// createHash pulled ~900 KB of crypto-browserify in). So intercept the
// imports during the build and name every one that reaches for a builtin.

const BUILTIN = new RegExp(
  `^(node:|bun:|bun$|(${builtinModules.map((m) => m.replace(/[/]/g, '\\/')).join('|')})($|/))`,
)

describe('core: no Bun or Node builtins in the worker graph', () => {
  // The Android worker and its page, as android/build.sh bundles them — the
  // core and the storage adapter included.
  test('src/host/worker.ts and worker_page.ts bundle for the browser without touching one', async () => {
    const hits: string[] = []
    const result = await Bun.build({
      entrypoints: ['src/host/worker.ts', 'src/host/worker_page.ts'],
      format: 'esm',
      target: 'browser',
      plugins: [
        {
          name: 'builtin-tripwire',
          setup(build) {
            build.onResolve({ filter: BUILTIN }, (args) => {
              hits.push(`${args.importer.replace(process.cwd() + '/', '')} → ${args.path}`)
              return { path: args.path, external: true }
            })
          },
        },
      ],
    })
    expect(result.logs.filter((l) => l.level === 'error').map((l) => l.message)).toEqual([])
    expect(result.success).toBe(true)
    expect(hits).toEqual([])
  }, 60_000)
})
