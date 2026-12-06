// The core's Db (src/db.ts) over sqlite-wasm, for the Android worker
// (APP_DESIGN.md §5). It reproduces what bun:sqlite does for the calls the
// core makes; test/unit/wasm_db.test.ts runs the same operations on both and
// compares, and the whole suite runs on it with BRIDGE_TEST_DB=wasm.
//
// Binding, stepping and reading go through the C API rather than oo1's Stmt
// wrappers, because oo1 differs from bun:sqlite where it matters:
//  - a JS number that is not a safe integer is bound as INTEGER by oo1 (1e20
//    wraps to 7766279631452241920) and as REAL by bun; -0 likewise;
//  - oo1 warns on the console for every failed step, and its reset after a
//    failed step throws the same error again.
// oo1 still prepares and finalizes statements and owns the handle.
//
// One deliberate difference: an INTEGER beyond 2^53 throws here, where bun
// returns a rounded number. Nothing the bridge stores gets near it (sats stay
// below 21e14); the first value that would is better as an error than as a
// silently wrong amount.
import type { Database as OoDatabase, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import type { Db, DbStatement, RunResult, SqlValue } from '../db'

const SQLITE_ROW = 100
const SQLITE_DONE = 101
const SQLITE_INTEGER = 1
const SQLITE_FLOAT = 2
const SQLITE_TEXT = 3
const SQLITE_BLOB = 4

/** bun:sqlite's error shape: name, message = sqlite3_errmsg, code, errno. */
export class SQLiteError extends Error {
  override name = 'SQLiteError'
  constructor(
    message: string,
    readonly code: string,
    readonly errno: number,
    readonly byteOffset: number,
  ) {
    super(message)
  }
}

export class WasmDb implements Db {
  private readonly statements = new Map<string, WasmStatement>()
  private closed = false

  constructor(
    private readonly sqlite3: Sqlite3Static,
    /** The oo1 handle; the host opens it on the VFS it wants (OPFS SAH pool, :memory:). */
    readonly raw: OoDatabase,
  ) {
    sqlite3.capi.sqlite3_extended_result_codes(this.pointer, 1)
  }

  get pointer(): number {
    return this.raw.pointer as number
  }

  get capi(): Sqlite3Static['capi'] {
    return this.sqlite3.capi
  }

  get wasm(): Sqlite3Static['wasm'] {
    return this.sqlite3.wasm
  }

  /** bun:sqlite's `inTransaction`. */
  get inTransaction(): boolean {
    this.assertOpen()
    return this.capi.sqlite3_get_autocommit(this.pointer) === 0
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R, P extends SqlValue | SqlValue[] = SqlValue[]>(sql: string): DbStatement<R, P extends any[] ? P : [P]> {
    this.assertOpen()
    let stmt = this.statements.get(sql)
    if (!stmt) {
      let prepared: PreparedStatement
      try {
        // Like bun's, only the first statement of the string is prepared.
        prepared = this.raw.prepare(sql)
      } catch {
        throw this.lastError()
      }
      stmt = new WasmStatement(this, prepared)
      this.statements.set(sql, stmt)
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return stmt as unknown as DbStatement<R, P extends any[] ? P : [P]>
  }

  exec(sql: string): void {
    this.assertOpen()
    if (this.capi.sqlite3_exec(this.pointer, sql, 0, 0, 0) !== 0) throw this.lastError()
  }

  // bun:sqlite's transaction (its port of better-sqlite3's): BEGIN/COMMIT at
  // the top level, a savepoint inside another transaction, undo on throw. Like
  // bun, it does not look at what fn returns — an async fn commits at its
  // first await.
  transaction<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this
    return function transaction(this: unknown, ...args: A): T {
      const nested = db.inTransaction
      const before = nested ? 'SAVEPOINT "wasm_db_savepoint"' : 'BEGIN'
      const after = nested ? 'RELEASE "wasm_db_savepoint"' : 'COMMIT'
      const undo = nested ? 'ROLLBACK TO "wasm_db_savepoint"' : 'ROLLBACK'
      try {
        db.exec(before)
        const result = fn.apply(this, args)
        db.exec(after)
        return result
      } catch (err) {
        if (db.inTransaction) {
          db.exec(undo)
          if (nested) db.exec(after)
        }
        throw err
      }
    }
  }

  /** The whole database as bytes — what an export downloads (APP_DESIGN.md §5.4). */
  serialize(): Uint8Array {
    this.assertOpen()
    return this.capi.sqlite3_js_db_export(this.pointer)
  }

  /** A :memory: database holding `bytes` (a serialize() from either host). */
  static deserialize(sqlite3: Sqlite3Static, bytes: Uint8Array): WasmDb {
    const { capi, wasm } = sqlite3
    const db = new WasmDb(sqlite3, new sqlite3.oo1.DB(':memory:', 'c'))
    // A plain Uint8Array copy: allocFromTypedArray rejects subclasses such as
    // the Buffer bun's Database.serialize() returns.
    const ptr = wasm.allocFromTypedArray(asRollbackJournal(bytes))
    const flags = capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE
    if (capi.sqlite3_deserialize(db.pointer, 'main', ptr, bytes.length, bytes.length, flags) !== 0) {
      const err = db.lastError()
      db.close()
      throw err
    }
    return db
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.statements.clear()
    this.raw.close() // finalizes every statement it prepared
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** The handle's current error, as bun:sqlite would throw it. */
  lastError(): SQLiteError {
    const code = this.capi.sqlite3_extended_errcode(this.pointer)
    return new SQLiteError(
      this.capi.sqlite3_errmsg(this.pointer),
      this.capi.sqlite3_js_rc_str(code) ?? `SQLITE_${code}`,
      code,
      this.capi.sqlite3_error_offset(this.pointer),
    )
  }

  private assertOpen(): void {
    if (this.closed) throw new RangeError('Cannot use a closed database')
  }
}

class WasmStatement implements DbStatement<unknown, SqlValue[]> {
  constructor(
    private readonly db: WasmDb,
    private readonly stmt: PreparedStatement,
  ) {}

  get(...params: SqlValue[]): unknown {
    return this.use(params, (p) => (this.step(p) ? this.row(p) : null))
  }

  all(...params: SqlValue[]): unknown[] {
    return this.use(params, (p) => {
      const rows: unknown[] = []
      while (this.step(p)) rows.push(this.row(p))
      return rows
    })
  }

  // bun reports sqlite3_changes() only if the statement changed something:
  // a SELECT or DDL after an UPDATE reads 0, not the UPDATE's count, and rows
  // changed by triggers or cascades are not added in.
  run(...params: SqlValue[]): RunResult {
    return this.use(params, (p) => {
      const { capi, pointer } = this.db
      const before = capi.sqlite3_total_changes(pointer)
      while (this.step(p)) {
        // drain
      }
      const changed = capi.sqlite3_total_changes(pointer) !== before
      return {
        changes: changed ? capi.sqlite3_changes(pointer) : 0,
        lastInsertRowid: toRowid(capi.sqlite3_last_insert_rowid(pointer) as unknown as bigint | number),
      }
    })
  }

  // Like bun: binds only when values are given, and keeps them after the call
  // (a later call with no values reuses them).
  private use<T>(params: SqlValue[], body: (p: number) => T): T {
    if (this.db.isClosed) throw new Error('Database has closed')
    const p = this.stmt.pointer as number
    if (params.length > 0) this.bindAll(p, params)
    try {
      return body(p)
    } finally {
      this.db.capi.sqlite3_reset(p) // its rc repeats a failed step's, already thrown
    }
  }

  private step(p: number): boolean {
    const rc = this.db.capi.sqlite3_step(p)
    if (rc === SQLITE_ROW) return true
    if (rc === SQLITE_DONE) return false
    throw this.db.lastError()
  }

  private bindAll(p: number, params: SqlValue[]): void {
    const { capi, wasm } = this.db
    const expected = capi.sqlite3_bind_parameter_count(p)
    if (params.length !== expected) {
      throw new Error(`SQLite query expected ${expected} values, received ${params.length}`)
    }
    params.forEach((v, i) => {
      const n = i + 1
      // sqlite3_bind_null's binding returns undefined, not SQLITE_OK.
      let rc: number | undefined
      if (v === null || v === undefined) rc = capi.sqlite3_bind_null(p, n)
      else if (typeof v === 'boolean') rc = capi.sqlite3_bind_int(p, n, v ? 1 : 0)
      else if (typeof v === 'number') {
        rc =
          Number.isSafeInteger(v) && !Object.is(v, -0)
            ? capi.sqlite3_bind_int64(p, n, BigInt(v))
            : capi.sqlite3_bind_double(p, n, v)
      } else if (typeof v === 'bigint') rc = capi.sqlite3_bind_int64(p, n, BigInt.asIntN(64, v))
      else if (typeof v === 'string') {
        // sqlite3_bind_text's own string path is broken in this build
        // ("pMem is not defined"); this is what oo1's bind does instead.
        const [ptr, len] = wasm.allocCString(v, true)
        rc = capi.sqlite3_bind_text(p, n, ptr, len, capi.SQLITE_WASM_DEALLOC)
      } else if (v instanceof Uint8Array) rc = capi.sqlite3_bind_blob(p, n, v, v.length, capi.SQLITE_WASM_DEALLOC)
      else throw new TypeError(`unsupported bind value at ${n}: ${Object.prototype.toString.call(v)} (positional SqlValue only)`)
      if ((rc ?? 0) !== 0) throw this.db.lastError()
    })
  }

  private row(p: number): Record<string, unknown> {
    const { capi, wasm } = this.db
    const out: Record<string, unknown> = {}
    const n = capi.sqlite3_column_count(p)
    for (let i = 0; i < n; i++) {
      const name = capi.sqlite3_column_name(p, i) as string
      switch (capi.sqlite3_column_type(p, i)) {
        case SQLITE_INTEGER:
          out[name] = toSafeNumber(capi.sqlite3_column_int64(p, i) as unknown as bigint, name)
          break
        case SQLITE_FLOAT:
          out[name] = capi.sqlite3_column_double(p, i)
          break
        case SQLITE_TEXT:
          out[name] = capi.sqlite3_column_text(p, i)
          break
        case SQLITE_BLOB: {
          const len = capi.sqlite3_column_bytes(p, i)
          const ptr = Number(capi.sqlite3_column_blob(p, i))
          out[name] = len === 0 ? new Uint8Array(0) : wasm.heap8u().slice(ptr, ptr + len)
          break
        }
        default:
          out[name] = null
      }
    }
    return out
  }
}

/**
 * A copy of a database image, marked rollback-journal. The desktop runs in
 * WAL mode and its header says so (bytes 18-19 = 2); an image with that
 * header has no -wal file beside it and will not open ("unable to open
 * database file"). The image itself is complete — sqlite3_serialize reads
 * through the WAL — so this sets the two bytes `PRAGMA journal_mode=DELETE`
 * would. Any import into a wasm VFS goes through here.
 */
export function asRollbackJournal(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes)
  if (copy.length >= 20 && copy[18] === 2 && copy[19] === 2) {
    copy[18] = 1
    copy[19] = 1
  }
  return copy
}

function toSafeNumber(v: bigint | number, column: string): number {
  const n = Number(v)
  if (!Number.isSafeInteger(n) || BigInt(n) !== BigInt(v)) {
    throw new RangeError(`INTEGER ${v} in column "${column}" is beyond 2^53; refusing to round it`)
  }
  return n
}

function toRowid(v: bigint | number): number | bigint {
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : BigInt(v)
}
