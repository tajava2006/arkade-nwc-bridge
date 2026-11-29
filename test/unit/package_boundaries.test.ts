import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'

// The workspace packages must stand alone: arkswapd's image carries only
// packages/, so an import that climbs out of it into the bridge's src/ works in
// the dev tree (tsc and the tests see src/) and fails only at container boot —
// that's how it was caught (2026-11-29). arkswap-core may import nothing but
// itself; arkswapd nothing but itself and arkswap-core (by package name).

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (name === 'node_modules' || name === 'proto') return []
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })

const relativeImports = (path: string): string[] =>
  [...readFileSync(path, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]!)

describe('workspace packages stand alone', () => {
  for (const pkg of ['packages/arkswap-core', 'packages/arkswapd']) {
    test(`${pkg} imports nothing outside itself`, () => {
      const escapes = files(pkg).flatMap((f) =>
        relativeImports(f)
          .filter((spec) => !normalize(join(dirname(f), spec)).startsWith(pkg + '/'))
          .map((spec) => `${f}: ${spec}`),
      )
      expect(escapes).toEqual([])
    })
  }
})
