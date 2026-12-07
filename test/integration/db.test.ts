import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createConnection } from '../../src/nostr/connections'
import { openTempDb, TEST_DB_DRIVER, type TempDb } from '../helpers/db'

describe('database migrations', () => {
  let temp: TempDb
  beforeEach(() => {
    temp = openTempDb()
  })
  afterEach(() => {
    temp.cleanup()
  })

  test('fresh boot creates all expected tables', () => {
    const tables = temp.db
      .query<{ name: string }, []>(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all()
      .map((r) => r.name)
    expect(tables).toEqual([
      'accounts',
      'atomic_swaps',
      'boarding_seen',
      'boltz_swaps',
      'bridge_server',
      'clink_offer',
      'clink_offer_receipts',
      'clink_subdust_receipts',
      'connections',
      'exit_broadcasts',
      'exit_dest',
      'exit_ops',
      'exit_proof_txs',
      'exit_vtxos',
      'history',
      'offboards',
      'processed_events',
      'schema_migrations',
      'transactions',
    ])
  })

  test('schema_migrations records every applied version exactly once', () => {
    const rows = temp.db
      .query<{ version: number; description: string }, []>(
        'SELECT version, description FROM schema_migrations ORDER BY version',
      )
      .all()
    // Bumps here are intentional. If you added a migration without
    // realizing, this test surfaces it. (v1 = 2026-07 epoch reset that
    // collapsed the original 16; v2 = atomic sub-dust swaps; v3 = atomic
    // swaps in the exit vault — source column + script-rebuild params;
    // v4 = fresh-start server selection, the bridge_server single row;
    // v5 = unified wallet history + boarding watermark; v6 = VHTLC sends;
    // v7 = arkswapd in bridge_server; v8 = a send's fee on its swap row.)
    expect(rows.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  test('re-opening the same db is idempotent (no double-apply)', () => {
    const db2 = temp.reopen()
    const count = db2
      .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM schema_migrations')
      .get()
    expect(count?.c).toBe(8)
  })

  test('a DB from a newer epoch (or pre-reset) is refused, not migrated over', () => {
    // Simulate a pre-epoch-reset DB: a migration version this build has
    // never heard of. Opening must throw instead of running against a
    // schema whose columns mean different things.
    temp.db
      .query('INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)')
      .run(16, 'pre-reset migration', 1)

    expect(() => temp.reopen()).toThrow(/newer than this build/)
  })

  // The desktop host's pragma (src/host/bun_db.ts); the Android pool VFS
  // uses a rollback journal (APP_DESIGN.md §5.2).
  test.skipIf(TEST_DB_DRIVER !== 'bun')('WAL journal mode is enabled', () => {
    const mode = temp.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()
    expect(mode?.journal_mode).toBe('wal')
  })

  test('foreign keys are enforced', () => {
    const fk = temp.db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()
    expect(fk?.foreign_keys).toBe(1)

    // A transactions row with no matching connection_id must be rejected.
    expect(() =>
      temp.db
        .query(
          `INSERT INTO transactions (connection_id, type, request_event_id, invoice, payment_hash, amount_msat, state, created_at)
           VALUES (?, 'incoming', 'e', 'i', 'p', 1000, 'pending', 1)`,
        )
        .run(99999),
    ).toThrow()
  })

  test('transactions.request_event_id is unique (replay protection)', () => {
    const conn = createConnection(temp.db, { label: null, relays: ['wss://r'] })
    const insert = () =>
      temp.db
        .query(
          `INSERT INTO transactions (connection_id, type, request_event_id, invoice, payment_hash, amount_msat, state, created_at)
           VALUES (?, 'incoming', 'evt-dupe', 'i', 'p', 1000, 'pending', 1)`,
        )
        .run(conn.connection.id)
    insert()
    expect(insert).toThrow()
  })
})
