import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { initSchema, type Db } from '../db'

// Compile-time proof that bun:sqlite satisfies the core's Db contract: if a
// core change starts calling something outside it, this line stops compiling.
const _bunSatisfiesDb: (db: Database) => Db = (db) => db
void _bunSatisfiesDb

/**
 * The desktop's storage: a file, WAL, synchronous=NORMAL (WAL keeps that safe
 * against power loss short of the last commits). No schema yet — that is the
 * core's (initSchema), run by createBridge.
 */
export function openBunDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true })

  const db = new Database(path, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  return db
}

/** An in-memory copy of a whole-file image (the /setup import). */
export function openBunImage(bytes: Uint8Array): Database {
  return Database.deserialize(bytes)
}

/**
 * openBunDb + the schema, for desktop-only callers that open their own handle
 * (tests, scripts). Returns bun:sqlite's own class so they keep its full API.
 */
export function openDatabase(path: string): Database {
  const db = openBunDb(path)
  initSchema(db)
  return db
}
