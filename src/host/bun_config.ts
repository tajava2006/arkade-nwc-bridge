import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { configFrom, serverOverridesFrom, type Config, type ConfigOverrides, type ServerOverrides } from '../config'

// Repo root, anchored to this file's location (src/host/../..) instead of the
// process cwd. `bun run <script>` cds to the package root, but running a
// file directly (`bun scripts/show-nsec.ts` from some other directory)
// keeps the caller's cwd — with cwd-relative paths that silently reads
// (or, on a fresh boot, *creates*) ./data somewhere outside the repo.
export const REPO_ROOT = join(import.meta.dir, '..', '..')

export const DB_PATH = join(REPO_ROOT, 'data', 'bridge.sqlite')

/** The desktop's config: the core's, plus where the sqlite file lives. */
export interface BunConfig extends Config {
  dbPath: string
}

// Discovery: the cwd's data/config.json wins over the repo root's. A config
// file at the cwd is a deliberate setup — it's how the regtest drill runs an
// isolated runtime (up.sh writes runtime/data/config.json and starts the
// bridge from there). The repo-root anchor exists for the opposite case:
// an *accidental* cwd (running a file directly from elsewhere) must not
// stray outside the repo — but such a cwd has no config.json, so the
// fallback covers it.
const OVERRIDE_CANDIDATES = [
  resolve(process.cwd(), 'data', 'config.json'),
  resolve(REPO_ROOT, 'data', 'config.json'),
]

export function loadConfig(): BunConfig {
  const { overrides, baseDir } = readOverridesFile()
  return {
    ...configFrom(overrides),
    // A relative override resolves against the loaded config's own base
    // (the directory holding its data/), so a config file means the same
    // thing no matter where the process started — the drill's sqlite lands
    // in ITS runtime, the repo config's in the repo.
    dbPath: overrides.dbPath ? resolve(baseDir, overrides.dbPath) : DB_PATH,
  }
}

/** The server set data/config.json pins, read fresh from disk on every call. */
export function readServerOverrides(): ServerOverrides {
  return serverOverridesFrom(readOverridesFile().overrides)
}

export function readOverridesFile(): { overrides: ConfigOverrides; baseDir: string } {
  const path = OVERRIDE_CANDIDATES.find((p) => existsSync(p))
  if (!path) return { overrides: {}, baseDir: REPO_ROOT }
  const baseDir = dirname(dirname(path)) // <base>/data/config.json → <base>
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ConfigOverrides
    const keys = Object.keys(parsed)
    if (keys.length > 0) {
      console.log(`config: overrides from ${path}: ${keys.join(', ')}`)
    }
    return { overrides: parsed, baseDir }
  } catch (err) {
    console.warn(`config: failed to read ${path}: ${(err as Error).message}`)
    return { overrides: {}, baseDir }
  }
}
