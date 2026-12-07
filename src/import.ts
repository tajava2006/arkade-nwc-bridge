import { getPublicKey, nip19 } from 'nostr-tools'
import { loadAccount } from './account'
import { initSchema, type Db, type SqlValue } from './db'

// Restoring a whole bridge from a backup image (the Backup tab's download,
// from either host) into a fresh database — APP_DESIGN.md §5.4. Core code:
// each host only opens the image with its own engine (Platform.openImage).
//
// The image is opened as a separate in-memory database and brought up to this
// build's schema with the same migrations a live file gets, then every table
// is copied row by row inside one transaction. Copying through SQL values is
// exact here because the schema holds only INTEGER and TEXT columns. An
// integer beyond 2^53 would not survive the trip through a JS number, so the
// copy refuses one instead of storing it rounded.

export class ImportError extends Error {}

export interface ImportSummary {
  npub: string
  tables: number
  rows: number
}

const SQLITE_MAGIC = 'SQLite format 3\0'

/** A cheap check before handing bytes to an engine: is this a SQLite file at all? */
export function looksLikeSqlite(bytes: Uint8Array): boolean {
  if (bytes.length < 100) return false
  for (let i = 0; i < SQLITE_MAGIC.length; i++) {
    if (bytes[i] !== SQLITE_MAGIC.charCodeAt(i)) return false
  }
  return true
}

/** The account the image carries — the one a bridge on it would load. */
export function imageAccount(image: Db): { npub: string; privateKey: Uint8Array } {
  const account = loadAccount(image)
  if (!account) throw new ImportError('the backup holds no account')
  return { npub: nip19.npubEncode(getPublicKey(account.privateKey)), privateKey: account.privateKey }
}

/**
 * Checks the image and brings it to this build's schema, in memory: integrity,
 * the migrations (a newer schema is refused by initSchema itself), one account.
 */
export function prepareImage(image: Db): { npub: string; privateKey: Uint8Array } {
  const integrity = image.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()
  if (integrity?.integrity_check !== 'ok') {
    throw new ImportError(`the backup is damaged (integrity_check: ${integrity?.integrity_check ?? 'no answer'})`)
  }
  try {
    initSchema(image)
  } catch (err) {
    throw new ImportError(err instanceof Error ? err.message : String(err))
  }
  return imageAccount(image)
}

const userTables = (db: Db): string[] =>
  db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name",
    )
    .all()
    .map((r) => r.name)

const columns = (db: Db, table: string): string[] =>
  db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table.replace(/'/g, "''")}')`)
    .all()
    .map((r) => r.name)

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

/**
 * Replaces every row of `live` with the image's, in one transaction. `live`
 * must hold no account (the caller is in setup mode); `image` must have gone
 * through prepareImage. Foreign keys are checked at commit, not per insert,
 * so table order doesn't matter.
 */
export function copyImage(live: Db, image: Db): ImportSummary {
  const liveAccounts = live.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM accounts').get()?.n ?? 0
  if (liveAccounts > 0) throw new ImportError('this bridge already has an account')
  const { npub } = imageAccount(image)
  const imageTables = new Set(userTables(image))
  let tables = 0
  let rows = 0
  live.transaction(() => {
    live.exec('PRAGMA defer_foreign_keys = ON')
    const liveTables = userTables(live)
    for (const t of liveTables) live.exec(`DELETE FROM ${ident(t)}`)
    for (const t of liveTables) {
      if (!imageTables.has(t)) continue
      const imageCols = new Set(columns(image, t))
      const cols = columns(live, t).filter((c) => imageCols.has(c))
      if (cols.length === 0) continue
      const list = cols.map(ident).join(', ')
      const insert = live.query<unknown, SqlValue[]>(
        `INSERT INTO ${ident(t)} (${list}) VALUES (${cols.map(() => '?').join(', ')})`,
      )
      for (const row of image.query<Record<string, SqlValue>, []>(`SELECT ${list} FROM ${ident(t)}`).all()) {
        insert.run(
          ...cols.map((c) => {
            const v = row[c] ?? null
            if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) {
              throw new ImportError(`${t}.${c} holds an integer beyond 2^53; refusing to store it rounded`)
            }
            return v
          }),
        )
        rows++
      }
      tables++
    }
  })()
  return { npub, tables, rows }
}
