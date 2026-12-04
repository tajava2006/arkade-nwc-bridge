import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { canServerTransition, initialState, type Direction, type ServerState } from './state.ts'

// Swap rows must survive a restart: presigs, preimage and state are what let a
// half-done swap still be claimed, refunded or settled.

interface Migration {
  version: number
  description: string
  sql: string
}

// Append-only. Never edit a shipped entry; add a new version that corrects it.
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'atomic sub-dust swaps (carried over from the Boltz fork model)',
    sql: `
      -- payment_hash is UNIQUE: one swap per invoice (dedup, F17 idempotent init
      -- reads it back). fee_sats and self_delay are frozen at init — the split
      -- the funder presigns is computed from them, so a config or arkd change
      -- between init and fund must not move them.
      CREATE TABLE swaps (
        id               TEXT    PRIMARY KEY,
        direction        TEXT    NOT NULL CHECK (direction IN ('send', 'receive')),
        payment_hash     TEXT    NOT NULL UNIQUE,
        state            TEXT    NOT NULL,
        amount           INTEGER NOT NULL,
        refund_locktime  INTEGER NOT NULL,
        user_pubkey      TEXT    NOT NULL,
        fee_sats         INTEGER NOT NULL DEFAULT 0,
        self_delay       TEXT,
        invoice          TEXT,
        funding_outpoint TEXT,
        funding_value    INTEGER,
        presigs          TEXT,
        preimage         TEXT,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );
      CREATE INDEX idx_swaps_direction_state ON swaps(direction, state);
    `,
  },
  {
    version: 2,
    description: 'dust+ swaps on the VHTLC (F32_VHTLC_PLAN): its CSV delays, frozen at init',
    // NULL = the 4-leaf script (every row before this, and sub-dust after).
    // JSON {claimDelaySecs, refundDelaySecs, refundNoReceiverDelaySecs}; T stays
    // in refund_locktime. Frozen like fee_sats: the script address is built
    // from them, so they can't move between init and fund.
    sql: `ALTER TABLE swaps ADD COLUMN vhtlc TEXT;`,
  },
  {
    version: 3,
    description: 'on-chain execution of a VHTLC swap (F32_VHTLC_PLAN §7)',
    // NULL = never left Ark. JSON OnchainProgress: set once the executor takes a
    // swap whose VHTLC an unroll reached, so the offchain paths step aside.
    sql: `ALTER TABLE swaps ADD COLUMN onchain TEXT;`,
  },
  {
    version: 4,
    description: 'internal payments: one swap per invoice per direction, internal_send on the receive',
    // One user paying another's invoice through us has a send and a receive on
    // the same payment hash (lnd/internal.ts), so the hash is unique per
    // direction now; the idempotent inits still read their own direction back.
    // internal_send: the send swap paying this receive here instead of over
    // Lightning — set once, while the receive is still invoice_issued. SQLite
    // can't drop a column constraint, so the table is rebuilt.
    sql: `
      CREATE TABLE swaps_v4 (
        id               TEXT    PRIMARY KEY,
        direction        TEXT    NOT NULL CHECK (direction IN ('send', 'receive')),
        payment_hash     TEXT    NOT NULL,
        state            TEXT    NOT NULL,
        amount           INTEGER NOT NULL,
        refund_locktime  INTEGER NOT NULL,
        user_pubkey      TEXT    NOT NULL,
        fee_sats         INTEGER NOT NULL DEFAULT 0,
        self_delay       TEXT,
        invoice          TEXT,
        funding_outpoint TEXT,
        funding_value    INTEGER,
        presigs          TEXT,
        preimage         TEXT,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        vhtlc            TEXT,
        onchain          TEXT,
        internal_send    TEXT,
        UNIQUE (payment_hash, direction)
      );
      INSERT INTO swaps_v4 (id, direction, payment_hash, state, amount, refund_locktime, user_pubkey, fee_sats,
        self_delay, invoice, funding_outpoint, funding_value, presigs, preimage, created_at, updated_at, vhtlc, onchain)
      SELECT id, direction, payment_hash, state, amount, refund_locktime, user_pubkey, fee_sats,
        self_delay, invoice, funding_outpoint, funding_value, presigs, preimage, created_at, updated_at, vhtlc, onchain
      FROM swaps;
      DROP TABLE swaps;
      ALTER TABLE swaps_v4 RENAME TO swaps;
      CREATE INDEX idx_swaps_direction_state ON swaps(direction, state);
    `,
  },
]

export interface SwapRow {
  id: string
  direction: Direction
  paymentHash: string
  state: ServerState
  amount: number
  refundLocktime: number
  userPubkey: string
  feeSats: number
  selfDelay: bigint | null
  invoice: string | null
  fundingOutpoint: string | null
  fundingValue: number | null
  presigs: string | null
  preimage: string | null
  /** Set for a VHTLC swap; null for the 4-leaf script. */
  vhtlc: VhtlcDelays | null
  /** Set once the on-chain executor owns the swap. */
  onchain: OnchainProgress | null
  /** A receive only: the send swap paying it here rather than over Lightning (lnd/internal.ts). */
  internalSend: string | null
  createdAt: number
  updatedAt: number
}

export interface OnchainProgress {
  /** unrolling → csv_wait → spending → done; abandoned = nothing of ours to take (see reason). */
  stage: 'unrolling' | 'csv_wait' | 'spending' | 'done' | 'abandoned'
  /** Height the VHTLC output confirmed at (the CSV's start, and where a spend scan begins). */
  height?: number
  /** Our leaf spend, once broadcast; with its fee rate and broadcast height for the re-bump. */
  spendTxid?: string
  feeRate?: number
  broadcastHeight?: number
  reason?: string
}

export interface VhtlcDelays {
  claimDelaySecs: number
  refundDelaySecs: number
  refundNoReceiverDelaySecs: number
}

export interface NewSwap {
  id: string
  direction: Direction
  paymentHash: string
  amount: number
  refundLocktime: number
  userPubkey: string
  feeSats?: number
  selfDelay?: bigint
  invoice?: string
  vhtlc?: VhtlcDelays
}

/** Fields a transition may set in the same atomic UPDATE as the state change. */
export type SwapUpdate = Partial<Pick<SwapRow, 'fundingOutpoint' | 'fundingValue' | 'presigs' | 'preimage' | 'invoice'>>

export class DuplicatePaymentHash extends Error {}

const COLUMN: Record<keyof SwapUpdate, string> = {
  fundingOutpoint: 'funding_outpoint',
  fundingValue: 'funding_value',
  presigs: 'presigs',
  preimage: 'preimage',
  invoice: 'invoice',
}

interface DbRow {
  id: string
  direction: Direction
  payment_hash: string
  state: ServerState
  amount: number
  refund_locktime: number
  user_pubkey: string
  fee_sats: number
  self_delay: string | null
  invoice: string | null
  funding_outpoint: string | null
  funding_value: number | null
  presigs: string | null
  preimage: string | null
  vhtlc: string | null
  onchain: string | null
  internal_send: string | null
  created_at: number
  updated_at: number
}

const fromDb = (r: DbRow): SwapRow => ({
  id: r.id,
  direction: r.direction,
  paymentHash: r.payment_hash,
  state: r.state,
  amount: r.amount,
  refundLocktime: r.refund_locktime,
  userPubkey: r.user_pubkey,
  feeSats: r.fee_sats,
  selfDelay: r.self_delay === null ? null : BigInt(r.self_delay),
  invoice: r.invoice,
  fundingOutpoint: r.funding_outpoint,
  fundingValue: r.funding_value,
  presigs: r.presigs,
  preimage: r.preimage,
  vhtlc: r.vhtlc === null ? null : (JSON.parse(r.vhtlc) as VhtlcDelays),
  onchain: r.onchain === null ? null : (JSON.parse(r.onchain) as OnchainProgress),
  internalSend: r.internal_send,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

const nowSecs = () => Math.floor(Date.now() / 1000)

type Params = Record<string, string | number | bigint | boolean | null>

export class SwapStore {
  private constructor(readonly db: Database) {}

  static open(path: string): SwapStore {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    const db = new Database(path, { create: true, strict: true })
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at INTEGER NOT NULL
    )`)
    applyMigrations(db)
    return new SwapStore(db)
  }

  close(): void {
    this.db.close()
  }

  /** Throws `DuplicatePaymentHash` when the invoice already has a swap in this direction. */
  create(s: NewSwap): SwapRow {
    const now = nowSecs()
    try {
      this.db
        .query(
          `INSERT INTO swaps (id, direction, payment_hash, state, amount, refund_locktime, user_pubkey,
             fee_sats, self_delay, invoice, vhtlc, created_at, updated_at)
           VALUES ($id, $direction, $hash, $state, $amount, $T, $user, $fee, $delay, $invoice, $vhtlc, $now, $now)`,
        )
        .run({
          id: s.id,
          direction: s.direction,
          hash: s.paymentHash,
          state: initialState(s.direction),
          amount: s.amount,
          T: s.refundLocktime,
          user: s.userPubkey,
          fee: s.feeSats ?? 0,
          delay: s.selfDelay === undefined ? null : s.selfDelay.toString(),
          invoice: s.invoice ?? null,
          vhtlc: s.vhtlc ? JSON.stringify(s.vhtlc) : null,
          now,
        })
    } catch (e) {
      if (String((e as Error).message).includes('UNIQUE constraint failed: swaps.payment_hash')) {
        throw new DuplicatePaymentHash(`payment hash ${s.paymentHash} already has a swap`)
      }
      throw e
    }
    return this.get(s.id)!
  }

  /** Record the on-chain executor's progress (no state transition). */
  setOnchain(id: string, progress: OnchainProgress): void {
    this.db.query('UPDATE swaps SET onchain = $p, updated_at = $now WHERE id = $id').run({ p: JSON.stringify(progress), now: nowSecs(), id })
  }

  get(id: string): SwapRow | undefined {
    const r = this.db.query<DbRow, { id: string }>('SELECT * FROM swaps WHERE id = $id').get({ id })
    return r ? fromDb(r) : undefined
  }

  /** The swap in this direction for an invoice. Without a direction, the newest of the two (the operator CLI). */
  getByPaymentHash(paymentHash: string, direction?: Direction): SwapRow | undefined {
    const r = direction
      ? this.db
          .query<DbRow, { h: string; d: Direction }>('SELECT * FROM swaps WHERE payment_hash = $h AND direction = $d')
          .get({ h: paymentHash, d: direction })
      : this.db
          .query<DbRow, { h: string }>('SELECT * FROM swaps WHERE payment_hash = $h ORDER BY created_at DESC, id DESC LIMIT 1')
          .get({ h: paymentHash })
    return r ? fromDb(r) : undefined
  }

  /**
   * Claim a receive for one of our own sends (lnd/internal.ts): only while the
   * receive is still unpaid and nobody claimed it before. False when either no
   * longer holds — compare-and-set, like `transition`.
   */
  markInternal(receiveId: string, sendId: string): boolean {
    const res = this.db
      .query(
        `UPDATE swaps SET internal_send = $send, updated_at = $now
         WHERE id = $id AND direction = 'receive' AND state = 'invoice_issued' AND internal_send IS NULL`,
      )
      .run({ id: receiveId, send: sendId, now: nowSecs() })
    return res.changes === 1
  }

  /** Swap counts per direction and state (the operator CLI's getinfo). */
  counts(): { direction: Direction; state: string; n: number }[] {
    return this.db
      .query<{ direction: Direction; state: string; n: number }, []>('SELECT direction, state, COUNT(*) AS n FROM swaps GROUP BY direction, state ORDER BY direction, state')
      .all()
  }

  /** Newest first, for the operator CLI: optionally one direction and/or one state. */
  recent(opts: { direction?: Direction; state?: string; limit: number }): SwapRow[] {
    const where: string[] = []
    const params: Params = { limit: opts.limit }
    if (opts.direction) {
      where.push('direction = $direction')
      params.direction = opts.direction
    }
    if (opts.state) {
      where.push('state = $state')
      params.state = opts.state
    }
    return this.db
      .query<DbRow, Params>(
        `SELECT * FROM swaps ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT $limit`,
      )
      .all(params)
      .map(fromDb)
  }

  list(direction: Direction, states: readonly ServerState[]): SwapRow[] {
    if (states.length === 0) return []
    const params: Params = { direction }
    const names = states.map((s, i) => {
      params[`s${i}`] = s
      return `$s${i}`
    })
    return this.db
      .query<DbRow, Params>(
        `SELECT * FROM swaps WHERE direction = $direction AND state IN (${names.join(', ')}) ORDER BY created_at, id`,
      )
      .all(params)
      .map(fromDb)
  }

  /**
   * Compare-and-set: moves the row to `to` only if it is still in `from`, in
   * one UPDATE, together with `fields`. Returns false when another caller got
   * there first — two concurrent /send/fund calls cannot both win (F3).
   * An edge the state machine forbids is a bug and throws.
   */
  transition(id: string, from: ServerState, to: ServerState, fields: SwapUpdate = {}): boolean {
    const row = this.get(id)
    if (!row) throw new Error(`unknown swap ${id}`)
    if (!canServerTransition(row.direction, from, to)) {
      throw new Error(`illegal ${row.direction} transition ${from} → ${to} for swap ${id}`)
    }
    const params: Params = { id, from, to, now: nowSecs() }
    const sets = ['state = $to', 'updated_at = $now']
    for (const [key, value] of Object.entries(fields) as [keyof SwapUpdate, string | number | null | undefined][]) {
      if (value === undefined) continue
      sets.push(`${COLUMN[key]} = $${key}`)
      params[key] = value
    }
    const res = this.db.query(`UPDATE swaps SET ${sets.join(', ')} WHERE id = $id AND state = $from`).run(params)
    return res.changes === 1
  }
}

function applyMigrations(db: Database): void {
  const applied = new Set(
    db.query<{ version: number }, []>('SELECT version FROM schema_migrations').all().map((r) => r.version),
  )
  const maxKnown = MIGRATIONS[MIGRATIONS.length - 1]!.version
  const maxApplied = Math.max(0, ...applied)
  if (maxApplied > maxKnown) {
    throw new Error(`arkswapd database is schema v${maxApplied}, newer than this build (v${maxKnown}) — refusing a downgrade`)
  }
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue
    db.transaction(() => {
      db.exec(m.sql)
      db.query('INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.description,
        nowSecs(),
      )
    })()
  }
}
