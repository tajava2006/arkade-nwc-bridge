import { afterEach, describe, expect, test } from 'bun:test'
import { getPublicKey, nip19 } from 'nostr-tools'
import { createAccount, generatePrivateKey, loadAccount } from '../../src/account'
import type { Config } from '../../src/config'
import { type Db } from '../../src/db'
import { startWebServer, type WebServer } from '../../src/host/bun_web'
import { SseHub } from '../../src/lib/sse'
import type { OutboxWatcher } from '../../src/nostr/outbox'
import { getServerRow, setServerRow, type ValidateResult } from '../../src/server_config'
import type { AppStateRef } from '../../src/web/server'
import { openImageDb, openTempDb, TEST_DB_DRIVER, type TempDb } from '../helpers/db'

// /setup's restore (APP_DESIGN.md §5.4): a Backup-tab file brings the whole
// wallet into a fresh bridge, on either host's engine.

const CFG: Config = {
  network: 'bitcoin',
  arkServerUrl: 'https://stub',
  esploraUrls: ['https://stub-esplora'],
  httpBind: '127.0.0.1',
  httpPort: 0,
}

const SERVER = { arkServerUrl: 'https://ark.example', arkswapdUrl: 'https://swap.example' }

/** A wallet with a little of everything, exported as the Backup tab would. */
function sourceImage(edit?: (db: Db) => void): { bytes: Uint8Array; privateKey: Uint8Array } {
  const src = openTempDb()
  const privateKey = generatePrivateKey()
  createAccount(src.db, privateKey)
  setServerRow(src.db, SERVER)
  const now = Math.floor(Date.now() / 1000)
  src.db
    .query(
      `INSERT INTO connections (id, label, service_secret_hex, service_pubkey_hex, client_pubkey_hex, relays_json, created_at)
       VALUES (7, 'amethyst', ?, ?, ?, '["wss://relay.example"]', ?)`,
    )
    .run('aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32), now)
  src.db
    .query(
      `INSERT INTO transactions (connection_id, type, request_event_id, invoice, payment_hash, amount_msat, fees_paid_msat, state, created_at)
       VALUES (7, 'outgoing', 'ev1', 'lnbc1', ?, 21000, 1000, 'settled', ?)`,
    )
    .run('dd'.repeat(32), now)
  edit?.(src.db)
  const bytes = src.db.serialize()
  src.cleanup()
  return { bytes, privateKey }
}

interface Rig {
  web: WebServer
  temp: TempDb
  state: AppStateRef
  started: Uint8Array[]
}
let rig: Rig | undefined
afterEach(async () => {
  await rig?.web.stop()
  rig?.temp.cleanup()
  rig = undefined
})

function startRig(validate: ValidateResult = { ok: true }, lostAccount?: string): Rig {
  const temp = openTempDb()
  const state: AppStateRef = { current: { mode: 'setup' } }
  const started: Uint8Array[] = []
  const web = startWebServer({
    cfg: CFG,
    db: temp.db,
    state,
    sseHub: new SseHub(),
    outbox: {} as OutboxWatcher,
    bootReady: async () => {
      throw new Error('import must not take the /setup bring-up path')
    },
    startAccount: async (pk) => {
      started.push(pk)
    },
    openImage: openImageDb,
    lostAccount,
    validateServer: async () => validate,
  })
  rig = { web, temp, state, started }
  return rig
}

const post = (r: Rig, file: Uint8Array | null, opts: { confirm?: boolean; origin?: string } = {}) => {
  const form = new FormData()
  if (file) form.append('backup', new Blob([file]), 'bridge.sqlite')
  if (opts.confirm !== false) form.append('one_instance', 'on')
  return fetch(`${r.web.url}/setup/import`, {
    method: 'POST',
    body: form,
    redirect: 'manual',
    headers: opts.origin ? { origin: opts.origin } : {},
  })
}

const count = (db: Db, table: string): number => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n

describe('/setup import', () => {
  test('setup offers the restore form', async () => {
    const r = startRig()
    const body = await (await fetch(`${r.web.url}/setup`)).text()
    expect(body).toContain('action="/setup/import"')
    expect(body).toContain('enctype="multipart/form-data"')
  })

  test('restores the whole wallet and starts it the way a restart does', async () => {
    const r = startRig()
    const { bytes, privateKey } = sourceImage()
    const res = await post(r, bytes)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')

    const account = loadAccount(r.temp.db)!
    expect(nip19.npubEncode(getPublicKey(account.privateKey))).toBe(nip19.npubEncode(getPublicKey(privateKey)))
    expect(getServerRow(r.temp.db)).toEqual(SERVER)
    expect(count(r.temp.db, 'connections')).toBe(1)
    const tx = r.temp.db
      .query<{ amount_msat: number; fees_paid_msat: number; connection_id: number }, []>('SELECT * FROM transactions')
      .get()!
    expect(tx).toMatchObject({ amount_msat: 21000, fees_paid_msat: 1000, connection_id: 7 })
    expect(r.started.length).toBe(1)
    expect(Buffer.from(r.started[0]!).toString('hex')).toBe(Buffer.from(privateKey).toString('hex'))
  })

  test('a desktop file as it sits on disk (WAL header) imports', async () => {
    const r = startRig()
    const { bytes } = sourceImage()
    const wal = new Uint8Array(bytes)
    wal[18] = 2
    wal[19] = 2
    expect((await post(r, wal)).status).toBe(303)
    expect(loadAccount(r.temp.db)).not.toBeNull()
  })

  test('the server not answering does not block a restore (the exit tab needs it then)', async () => {
    const r = startRig({ ok: false, reason: 'Ark server unreachable at https://ark.example: timeout', unreachable: true })
    expect((await post(r, sourceImage().bytes)).status).toBe(303)
    expect(r.started.length).toBe(1)
  })

  test('a server that answers wrong refuses it, and nothing is written', async () => {
    const r = startRig({ ok: false, reason: "Ark server reports network 'regtest', but this bridge runs 'bitcoin'." })
    const res = await post(r, sourceImage().bytes)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("network &#39;regtest&#39;")
    expect(loadAccount(r.temp.db)).toBeNull()
    expect(count(r.temp.db, 'connections')).toBe(0)
    expect(r.started.length).toBe(0)
  })

  test('refusals: no confirmation, no file, not SQLite, no account, a newer schema, a cross-origin post', async () => {
    const r = startRig()
    const { bytes } = sourceImage()
    expect(await (await post(r, bytes, { confirm: false })).text()).toContain('stopped for good')
    expect(await (await post(r, null)).text()).toContain('Choose the backup file')
    expect(await (await post(r, new TextEncoder().encode('x'.repeat(200)))).text()).toContain('not a SQLite database')
    const empty = sourceImage((db) => db.exec('DELETE FROM accounts'))
    expect(await (await post(r, empty.bytes)).text()).toContain('holds no account')
    const newer = sourceImage((db) =>
      db.exec("INSERT INTO schema_migrations (version, description, applied_at) VALUES (999, 'future', 0)"),
    )
    expect(await (await post(r, newer.bytes)).text()).toContain('newer than this build')
    expect((await post(r, bytes, { origin: 'https://evil.example' })).status).toBe(403)
    expect(loadAccount(r.temp.db)).toBeNull()
    expect(r.started.length).toBe(0)
  })

  test('storage lost: setup offers only the restore, and a new wallet is refused', async () => {
    const { bytes, privateKey } = sourceImage()
    const npub = nip19.npubEncode(getPublicKey(privateKey))
    const r = startRig({ ok: true }, npub)
    const page = await (await fetch(`${r.web.url}/setup`)).text()
    expect(page).toContain("The wallet's storage is gone")
    expect(page).toContain(npub)
    expect(page).toContain('action="/setup/import"')
    expect(page).not.toContain('Generate new nsec')
    const fresh = await fetch(`${r.web.url}/setup`, {
      method: 'POST',
      body: new URLSearchParams({ mode: 'generate', server_choice: 'hoppe' }),
      redirect: 'manual',
    })
    expect(fresh.status).toBe(409)
    expect(loadAccount(r.temp.db)).toBeNull()
    // A refused restore keeps the restore-only page.
    expect(await (await post(r, bytes, { confirm: false })).text()).toContain("The wallet's storage is gone")
    expect((await post(r, bytes)).status).toBe(303)
    expect(loadAccount(r.temp.db)).not.toBeNull()
  })

  test('only in setup mode', async () => {
    const r = startRig()
    expect((await post(r, sourceImage().bytes)).status).toBe(303)
    // Now ready-ish (an account exists): a second import must not replace it.
    r.state.current = { mode: 'degraded' } as unknown as AppStateRef['current']
    const res = await post(r, sourceImage().bytes)
    expect(res.status).toBe(303)
    expect(r.started.length).toBe(1)
  })

  test('an integer beyond 2^53 is never stored rounded', async () => {
    const r = startRig()
    const big = 2n ** 60n + 1n
    const { bytes } = sourceImage((db) => db.query('UPDATE transactions SET amount_msat = ?').run(big))
    const res = await post(r, bytes)
    // bun:sqlite reads it back as a rounded number, so the copy must refuse;
    // sqlite-wasm reads a bigint, so it may copy — but then exactly.
    if (TEST_DB_DRIVER === 'bun') expect(res.status).toBe(400)
    if (res.status === 303) {
      const got = r.temp.db.query<{ v: string }, []>('SELECT CAST(amount_msat AS TEXT) AS v FROM transactions').get()!.v
      expect(got).toBe(big.toString())
    } else {
      expect(await res.text()).toContain('beyond 2^53')
      expect(loadAccount(r.temp.db)).toBeNull()
    }
  })
})
