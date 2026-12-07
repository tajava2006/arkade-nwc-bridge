// Print the bridge's key as a Bitcoin private key (WIF + tr() descriptor).
//
// Escape hatch #1 for the post-exit funds (src/recovery.ts says why; the
// Backup tab shows the same). Same sqlite conventions as show-nsec.ts: reads
// the db the bridge itself would use, or a copy passed as an absolute path
// argument.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { hexToBytes } from 'nostr-tools/utils'
import { loadConfig } from '../src/host/bun_config'
import { BITCOIN_KEY_NOTES, bitcoinKey } from '../src/recovery'

const config = loadConfig()
const dbPath = process.argv[2] ? resolve(process.argv[2]) : config.dbPath
if (!existsSync(dbPath)) {
  console.error(`no database at ${dbPath} — has the bridge completed /setup?`)
  process.exit(1)
}

// Read-only first (never touch a live db); fall back for WAL copies missing
// their sidecars — same dance as show-nsec.ts.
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

// The network the bridge runs on (data/config.json may say regtest).
const key = bitcoinKey(hexToBytes(row.nsec_hex), config.network)
console.log(`address:    ${key.address}`)
console.log(`WIF:        ${key.wif}`)
console.log(`descriptor: ${key.descriptor}`)
console.log()
console.log('Import into a normal Bitcoin wallet:')
for (const note of BITCOIN_KEY_NOTES) console.log(`- ${note}`)
