// Print the bridge's nostr identity from the sqlite file.
//
// The desktop recovery path: it reads the hex secret straight from the
// `accounts` table, no bridge running. The Backup tab shows the same thing
// behind a confirmation (src/recovery.ts is shared).
//
// `bun run show-nsec` reads the same sqlite the bridge itself would use
// (repo data/, or the config.json dbPath override). To point it at some
// other sqlite — e.g. a docker volume dir on the host — pass the file as
// an argument, as an absolute path: `bun run` cds to the repo root before
// this script sees a relative one.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { hexToBytes } from 'nostr-tools/utils'
import { loadConfig } from '../src/host/bun_config'
import { NOSTR_KEY_NOTES, nostrKey } from '../src/recovery'

const dbPath = process.argv[2] ? resolve(process.argv[2]) : loadConfig().dbPath
if (!existsSync(dbPath)) {
  console.error(`no database at ${dbPath} — has the bridge completed /setup?`)
  process.exit(1)
}

// Read-only first (never touch a live db); a WAL-mode file copied without
// its -shm/-wal sidecars can't be opened read-only (SQLITE_CANTOPEN — a
// readonly connection may not create the shm), so backups fall back to a
// normal open, which recreates the sidecars and writes nothing else.
let db: Database
try {
  db = new Database(dbPath, { readonly: true })
  db.query('SELECT 1 FROM accounts LIMIT 1').get()
} catch {
  db = new Database(dbPath)
}
const row = db
  .query<{ nsec_hex: string }, []>('SELECT nsec_hex FROM accounts ORDER BY id LIMIT 1')
  .get()
if (!row) {
  console.error(`${dbPath} exists but has no account row — complete /setup first`)
  process.exit(1)
}

const key = nostrKey(hexToBytes(row.nsec_hex))
console.log(`npub: ${key.npub}`)
console.log(`nsec: ${key.nsec}`)
for (const note of NOSTR_KEY_NOTES) console.log(`\n${note}`)
