import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import type { Db, SqlValue } from '../../src/db'
import { WasmDb } from '../../src/host/wasm_db'
import { loadSqlite3, openWasmMemoryDb } from '../helpers/db'

// WasmDb must answer every call the way bun:sqlite does (APP_DESIGN.md §5.1).
// Each case runs on a fresh bun:sqlite handle and a fresh WasmDb and compares
// what came back — value or thrown error — instead of restating bun's rules.
// The full suite on BRIDGE_TEST_DB=wasm covers the bridge's own queries; this
// covers the edges they may not reach.

const sqlite3 = await loadSqlite3()

type Outcome = { ok: unknown } | { err: { name: string; message: string; code?: unknown; errno?: unknown } }

function outcome(f: () => unknown): Outcome {
  try {
    return { ok: f() }
  } catch (e) {
    const err = e as Error & { code?: unknown; errno?: unknown }
    return { err: { name: err.name, message: err.message, code: err.code, errno: err.errno } }
  }
}

/** Run `f` on both drivers and require the same outcome. */
function same(f: (db: Db) => unknown): Outcome {
  const bun = new Database(':memory:')
  const wasm = openWasmMemoryDb()
  try {
    const want = outcome(() => f(bun))
    const got = outcome(() => f(wasm))
    expect(got).toEqual(want)
    return want
  } finally {
    bun.close()
    wasm.close()
  }
}

describe('WasmDb answers like bun:sqlite', () => {
  test('binding each value kind round-trips with the same storage class', () => {
    const values: SqlValue[] = [
      null,
      0,
      5,
      -1,
      2 ** 31,
      1.7e12, // a millisecond timestamp
      2 ** 53 - 1,
      2 ** 53, // not a safe integer: REAL, not INTEGER
      -(2 ** 53),
      1e20,
      -0,
      0.5,
      NaN,
      Infinity,
      5n,
      2n ** 62n,
      true,
      false,
      '',
      'text',
      'a\ud800b', // lone surrogate
      new Uint8Array(0),
      new Uint8Array([0, 1, 255]),
    ]
    for (const v of values) {
      // 2^62 reads back rounded on bun and throws on wasm — the one
      // deliberate difference, asserted below.
      const read = typeof v === 'bigint' && v > 2n ** 53n ? `CAST(? AS TEXT)` : '?'
      same((db) => db.query(`SELECT typeof(?) AS t, ${read} AS v, length(?) AS l`).get(v, v, v))
    }
    same((db) => db.query('SELECT ? AS v').get(undefined as unknown as SqlValue))
  })

  test('the value count: none binds NULL, a wrong count throws, values persist to a bare call', () => {
    same((db) => db.query('SELECT ? AS a, ? AS b').get())
    same((db) => db.query('SELECT ? AS a, ? AS b').get(1))
    same((db) => db.query('SELECT ? AS a').get(1, 2))
    same((db) => {
      const s = db.query('SELECT ? AS a')
      return [s.get(7), s.get(), s.all()]
    })
  })

  test('get / all on no rows, several rows, duplicate column names, a second statement', () => {
    same((db) => [db.query('SELECT 1 WHERE 0').get(), db.query('SELECT 1 WHERE 0').all()])
    same((db) => {
      db.exec('CREATE TABLE t(x); INSERT INTO t VALUES(1); INSERT INTO t VALUES(2)')
      return [db.query('SELECT x FROM t ORDER BY x').get(), db.query('SELECT x FROM t ORDER BY x').all()]
    })
    same((db) => db.query('SELECT 1 AS x, 2 AS x').get())
    same((db) => db.query('SELECT 1 AS a; SELECT 2 AS b').all()) // only the first is prepared
    same((db) => db.query("SELECT 1.0 AS r, '12' AS s, x'00ff' AS b").get())
  })

  test('run(): changes and lastInsertRowid across statement kinds', () => {
    same((db) => {
      db.exec(`
        CREATE TABLE t(id INTEGER PRIMARY KEY, a);
        CREATE TABLE log(y);
        CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES(new.a); INSERT INTO log VALUES(new.a); END;
        CREATE TABLE par(id INTEGER PRIMARY KEY);
        CREATE TABLE ch(pid REFERENCES par(id) ON DELETE CASCADE);
        CREATE TABLE r(k PRIMARY KEY, v);
        PRAGMA foreign_keys = ON;
      `)
      const out: unknown[] = []
      out.push(db.query('INSERT INTO t(a) VALUES(?)').run('x')) // trigger rows not counted
      out.push(db.query('INSERT INTO t(a) VALUES(?)').run('y'))
      out.push(db.query('UPDATE t SET a = a').run())
      out.push(db.query('SELECT * FROM t').run()) // not a write: 0, not the UPDATE's 2
      out.push(db.query('CREATE TABLE z(x)').run())
      out.push(db.query('UPDATE t SET a = 1 WHERE 0').run())
      db.exec('INSERT INTO par VALUES(1); INSERT INTO ch VALUES(1); INSERT INTO ch VALUES(1)')
      out.push(db.query('DELETE FROM par').run()) // cascade not counted
      out.push(db.query("INSERT INTO r VALUES(1, 'a')").run())
      out.push(db.query("INSERT OR REPLACE INTO r VALUES(1, 'b')").run())
      out.push(db.query("INSERT INTO t(a) VALUES('r') RETURNING id").get())
      return out
    })
  })

  test('errors: message, code and errno match bun’s SQLiteError', () => {
    same((db) => {
      db.exec('CREATE TABLE u(x UNIQUE); INSERT INTO u VALUES(1)')
      return db.query('INSERT INTO u VALUES(?)').run(1)
    })
    same((db) => db.exec('CREATE TABLE u(x UNIQUE); INSERT INTO u VALUES(1); INSERT INTO u VALUES(1)'))
    same((db) => db.query('SELECT * FROM nope').get())
    same((db) => db.exec('SELEC 1'))
    same((db) => {
      db.exec('PRAGMA foreign_keys = ON; CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(pid NOT NULL REFERENCES p(id))')
      return db.query('INSERT INTO c VALUES(?)').run(9)
    })
    same((db) => {
      db.exec('CREATE TABLE n(x NOT NULL)')
      return db.query('INSERT INTO n VALUES(?)').run(null)
    })
    // the statement is usable again after a failed step
    same((db) => {
      db.exec('CREATE TABLE u(x UNIQUE)')
      const ins = db.query('INSERT INTO u VALUES(?)')
      ins.run(1)
      try {
        ins.run(1)
      } catch {
        // expected
      }
      return [ins.run(2), db.query('SELECT x FROM u ORDER BY x').all()]
    })
  })

  test('transaction(): commit, rollback, nesting, return value, this and args', () => {
    same((db) => {
      db.exec('CREATE TABLE n(x)')
      const ins = (x: number) => db.query('INSERT INTO n VALUES(?)').run(x)
      const ok = db.transaction((a: number, b: number) => (ins(a), ins(b), a + b))
      const bad = db.transaction(() => {
        ins(9)
        throw new Error('boom')
      })
      const inner = db.transaction(() => {
        ins(2)
        throw new Error('inner')
      })
      const outer = db.transaction(() => {
        ins(1)
        try {
          inner()
        } catch {
          // the savepoint is undone, the outer transaction goes on
        }
        ins(3)
      })
      const out: unknown[] = [ok(10, 20)]
      out.push(outcome(bad))
      outer()
      out.push(db.query('SELECT group_concat(x) AS g FROM n').get())
      out.push(db.transaction(function (this: unknown) {
        return this === undefined
      })())
      return out
    })
  })

  test('transaction(): an async fn commits at its first await, like bun', () => {
    same((db) => {
      db.exec('CREATE TABLE n(x)')
      const f = db.transaction(async () => {
        db.query('INSERT INTO n VALUES(1)').run()
        await 0
      })
      const p = f()
      const inTx = (db as unknown as { inTransaction: boolean }).inTransaction
      void p
      return [p instanceof Promise, inTx, db.query('SELECT count(*) AS c FROM n').get()]
    })
  })

  test('query() hands back the same statement for the same SQL', () => {
    same((db) => db.query('SELECT 1') === db.query('SELECT 1'))
  })

  test('close: twice is fine; using it afterwards throws the same errors', () => {
    same((db) => {
      db.close()
      db.close()
      return 'ok'
    })
    same((db) => {
      db.close()
      return db.query('SELECT 1').get()
    })
    same((db) => {
      const s = db.query('SELECT 1 AS a')
      db.close()
      return s.get()
    })
  })
})

describe('WasmDb: where it differs on purpose', () => {
  test('an INTEGER beyond 2^53 throws instead of rounding', () => {
    const bun = new Database(':memory:')
    const wasm = openWasmMemoryDb()
    expect(bun.query('SELECT 9007199254740993 AS v').get()).toEqual({ v: 9007199254740992 })
    expect(() => wasm.query('SELECT 9007199254740993 AS v').get()).toThrow(/beyond 2\^53/)
    bun.close()
    wasm.close()
  })

  test('binds are positional values only: no object or array arguments', () => {
    const wasm = openWasmMemoryDb()
    expect(() => wasm.query('SELECT ? AS a').get({ x: 1 } as unknown as SqlValue)).toThrow(TypeError)
    wasm.close()
  })
})

describe('export / import between the hosts (APP_DESIGN.md §5.4)', () => {
  const seed = (db: Db): void => {
    db.exec(`CREATE TABLE k(id INTEGER PRIMARY KEY, sk BLOB, note TEXT, amt INTEGER)`)
    db.query('INSERT INTO k(sk, note, amt) VALUES(?, ?, ?)').run(new Uint8Array(32).fill(7), 'ключ ✓', 2_100_000_000_000_000)
  }
  const read = (db: Db) => db.query('SELECT id, sk, note, amt FROM k').all()

  test('a desktop database (WAL, from a file) opens in the wasm host', () => {
    const dir = `${process.env.TMPDIR ?? '/tmp'}/wasm-db-${crypto.randomUUID()}`
    const bun = new Database(`${dir}.sqlite`, { create: true })
    bun.exec('PRAGMA journal_mode = WAL')
    seed(bun)
    const bytes = bun.serialize()
    const want = read(bun)
    bun.close()
    const wasm = WasmDb.deserialize(sqlite3, bytes)
    expect(read(wasm)).toEqual(want)
    wasm.close()
  })

  test('a wasm database opens on the desktop', () => {
    const wasm = openWasmMemoryDb()
    seed(wasm)
    const want = read(wasm)
    const bun = Database.deserialize(wasm.serialize())
    wasm.close()
    expect(read(bun)).toEqual(want)
    bun.close()
  })
})
