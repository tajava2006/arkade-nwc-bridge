import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import { initSchema, type Db } from '../../src/db'
import { openDatabase } from '../../src/host/bun_db'
import { WasmDb } from '../../src/host/wasm_db'

// Every unit/integration test opens its database here, so the suite runs on
// either driver (APP_DESIGN.md §5.1):
//   bun test …                      bun:sqlite, a temp file (the desktop)
//   BRIDGE_TEST_DB=wasm bun test …  sqlite-wasm in memory (the Android worker)
// A semantic gap in the adapter shows up as a red test on the same
// assertions that guard the desktop.

export type TestDbDriver = 'bun' | 'wasm'

const requested = process.env.BRIDGE_TEST_DB ?? 'bun'
if (requested !== 'bun' && requested !== 'wasm') throw new Error(`BRIDGE_TEST_DB=${requested}: expected bun or wasm`)
export const TEST_DB_DRIVER: TestDbDriver = requested

let sqlite3: Sqlite3Static | undefined
/** The sqlite-wasm module, initialized once per test process. */
export async function loadSqlite3(): Promise<Sqlite3Static> {
  sqlite3 ??= await sqlite3InitModule()
  return sqlite3
}
if (TEST_DB_DRIVER === 'wasm') await loadSqlite3()

export function openWasmMemoryDb(): WasmDb {
  if (!sqlite3) throw new Error('sqlite-wasm not loaded: await loadSqlite3() first')
  return new WasmDb(sqlite3, new sqlite3.oo1.DB(':memory:', 'c'))
}

/** An empty database, no schema — for tests that set up only their own tables. */
export function openMemoryDb(): Db {
  return TEST_DB_DRIVER === 'wasm' ? openWasmMemoryDb() : new Database(':memory:')
}

/** A whole-file image opened in memory on the test's driver (Platform.openImage). */
export function openImageDb(bytes: Uint8Array): Db {
  return TEST_DB_DRIVER === 'wasm' ? WasmDb.deserialize(sqlite3!, bytes) : Database.deserialize(bytes)
}

export interface TempDb {
  /** Schema applied, as the bridge opens it. */
  db: Db
  /**
   * Close the current handle and open the same data again (schema re-run),
   * as a restart would. Don't close `db` yourself first.
   */
  reopen(): Db
  cleanup(): void
}

export function openTempDb(): TempDb {
  if (TEST_DB_DRIVER === 'wasm') {
    let db: WasmDb = openWasmMemoryDb()
    initSchema(db)
    return {
      db,
      reopen() {
        // No file to reopen: carry the bytes across, as an export/import would.
        const bytes = db.serialize()
        db.close()
        db = WasmDb.deserialize(sqlite3!, bytes)
        initSchema(db)
        return db
      },
      cleanup() {
        db.close()
      },
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'nwc-bridge-test-'))
  const path = join(dir, 'bridge.sqlite')
  let db = openDatabase(path)
  return {
    db,
    reopen: () => {
      db.close()
      db = openDatabase(path)
      return db
    },
    cleanup() {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
