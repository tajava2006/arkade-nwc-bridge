import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { openTempDb, type TempDb } from '../helpers/db'
import { ARK_SERVER_URL, ARKSWAPD_URL } from '../../src/defaults'
import {
  checkSwapPairing,
  clearServerRow,
  effectiveServerSet,
  getServerRow,
  resolveServerSet,
  setServerRow,
} from '../../src/server_config'

describe('server_config: bridge_server single row', () => {
  let temp: TempDb
  beforeEach(() => {
    temp = openTempDb()
  })
  afterEach(() => {
    temp.cleanup()
  })

  test('getServerRow is null before the first write', () => {
    expect(getServerRow(temp.db)).toBeNull()
  })

  test('setServerRow writes exactly one row (id=1) that getServerRow reads back; boltz_url is left empty', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.a' })
    expect(getServerRow(temp.db)).toEqual({ arkServerUrl: 'https://ark.a' })
    const row = temp.db.query<{ c: number; boltz: string }, []>('SELECT COUNT(*) AS c, MAX(boltz_url) AS boltz FROM bridge_server').get()
    expect(row).toEqual({ c: 1, boltz: '' })
  })

  test('setServerRow upserts — a second write overwrites, still one row', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.a' })
    setServerRow(temp.db, { arkServerUrl: 'https://ark.b' })
    expect(getServerRow(temp.db)).toEqual({ arkServerUrl: 'https://ark.b' })
    const c = temp.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM bridge_server').get()
    expect(c?.c).toBe(1)
  })

  test('a Boltz-era row (boltz_url filled) still reads back its Ark server', () => {
    temp.db
      .query('INSERT INTO bridge_server (id, ark_url, boltz_url, created_at) VALUES (1, ?, ?, ?)')
      .run('https://ark.old', 'https://boltz.old', 1)
    expect(getServerRow(temp.db)).toEqual({ arkServerUrl: 'https://ark.old' })
  })

  test('the CHECK (id=1) constraint rejects any second row', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.a' })
    expect(() =>
      temp.db.query('INSERT INTO bridge_server (id, ark_url, boltz_url, created_at) VALUES (2, ?, ?, ?)').run('https://ark.b', '', 1),
    ).toThrow()
  })

  test('the arkswapd travels in the row (v7) and reads back', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.a', arkswapdUrl: 'https://swap.a' })
    expect(getServerRow(temp.db)).toEqual({ arkServerUrl: 'https://ark.a', arkswapdUrl: 'https://swap.a' })
  })

  test('clearServerRow removes the row', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.a' })
    clearServerRow(temp.db)
    expect(getServerRow(temp.db)).toBeNull()
  })
})

describe('server_config: resolveServerSet precedence (config.json > row > defaults)', () => {
  let temp: TempDb
  beforeEach(() => {
    temp = openTempDb()
  })
  afterEach(() => {
    temp.cleanup()
  })

  test('no row, no override → the operator pair', () => {
    expect(resolveServerSet(temp.db, {})).toEqual({ arkServerUrl: ARK_SERVER_URL, arkswapdUrl: ARKSWAPD_URL })
  })

  test('row with its arkswapd, no override → row', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.row', arkswapdUrl: 'https://swap.row' })
    expect(resolveServerSet(temp.db, {})).toEqual({ arkServerUrl: 'https://ark.row', arkswapdUrl: 'https://swap.row' })
  })

  test('a config.json Ark server wins over the row, and takes Lightning with it', () => {
    setServerRow(temp.db, { arkServerUrl: 'https://ark.row', arkswapdUrl: 'https://swap.row' })
    expect(resolveServerSet(temp.db, { arkServerUrl: 'https://ark.cfg', arkswapdUrl: 'https://swap.cfg' })).toEqual({
      arkServerUrl: 'https://ark.cfg',
      arkswapdUrl: 'https://swap.cfg',
    })
  })
})

describe('server_config: effectiveServerSet keeps the pair together', () => {
  test('config.json pins the Ark server without `lightning` → Ark-only, never the row\'s or default arkswapd', () => {
    // The exit drill: a regtest arkd pinned, no swap services. Inheriting the
    // operator's mainnet arkswapd here would fail /setup's pairing check.
    expect(effectiveServerSet(null, { arkServerUrl: 'http://arkd:7070' })).toEqual({ arkServerUrl: 'http://arkd:7070' })
    expect(
      effectiveServerSet({ arkServerUrl: ARK_SERVER_URL, arkswapdUrl: ARKSWAPD_URL }, { arkServerUrl: 'http://arkd:7070' }),
    ).toEqual({ arkServerUrl: 'http://arkd:7070' })
  })

  test('a pre-v7 row on the operator\'s Ark server gets the operator\'s arkswapd', () => {
    expect(effectiveServerSet({ arkServerUrl: ARK_SERVER_URL }, {})).toEqual({
      arkServerUrl: ARK_SERVER_URL,
      arkswapdUrl: ARKSWAPD_URL,
    })
  })

  test('a pre-v7 row on another Ark server stays Ark-only (the operator\'s arkswapd would not pair)', () => {
    expect(effectiveServerSet({ arkServerUrl: 'https://ark.other' }, {})).toEqual({ arkServerUrl: 'https://ark.other' })
  })

  test('a `lightning` block alone overrides the row\'s arkswapd', () => {
    expect(
      effectiveServerSet({ arkServerUrl: 'https://ark.row', arkswapdUrl: 'https://swap.row' }, { arkswapdUrl: 'http://arkswapd:9010' }),
    ).toEqual({ arkServerUrl: 'https://ark.row', arkswapdUrl: 'http://arkswapd:9010' })
  })
})

describe('server_config: checkSwapPairing', () => {
  const SIGNER = '02' + 'ab'.repeat(32)
  let reply: { status: number; body: unknown }
  let server: ReturnType<typeof Bun.serve>
  let url: string
  beforeEach(() => {
    reply = { status: 200, body: { network: 'bitcoin', arkSignerPubkey: SIGNER } }
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) =>
        new URL(req.url).pathname === '/v1/swap/info'
          ? Response.json(reply.body, { status: reply.status })
          : new Response('not found', { status: 404 }),
    })
    url = `http://127.0.0.1:${server.port}`
  })
  afterEach(() => {
    server.stop(true)
  })

  test('same network and signer → ok (compared x-only)', async () => {
    expect(await checkSwapPairing(url, 'bitcoin', SIGNER)).toEqual({ ok: true })
    reply.body = { network: 'bitcoin', arkSignerPubkey: 'ab'.repeat(32) }
    expect(await checkSwapPairing(url, 'bitcoin', SIGNER)).toEqual({ ok: true })
  })

  test('another Ark server\'s arkswapd → refused, naming both signers', async () => {
    reply.body = { network: 'bitcoin', arkSignerPubkey: '03' + 'cd'.repeat(32) }
    const r = await checkSwapPairing(url, 'bitcoin', SIGNER)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('different Ark server')
  })

  test('wrong network → refused', async () => {
    reply.body = { network: 'regtest', arkSignerPubkey: SIGNER }
    const r = await checkSwapPairing(url, 'bitcoin', SIGNER)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain("'regtest'")
  })

  test('no /v1/swap/info (an older arkswapd, or not one) → refused with the hint', async () => {
    const r = await checkSwapPairing(`${url}/nope`, 'bitcoin', SIGNER)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('HTTP 404')
  })

  test('arkswapd answering 503 (its arkd down) → refused', async () => {
    reply = { status: 503, body: { error: 'arkd unreachable' } }
    const r = await checkSwapPairing(url, 'bitcoin', SIGNER)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('HTTP 503')
  })

  test('unreachable → refused', async () => {
    server.stop(true)
    const r = await checkSwapPairing(url, 'bitcoin', SIGNER)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('unreachable')
  })
})
