import '../../src/polyfills'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hex } from '@scure/base'
import { DefaultVtxo, SingleKey, type ArkTxInput } from '@arkade-os/sdk'
import {
  AtomicVtxoScript,
  buildVhtlc,
  claimAlone,
  computeClaimSplit,
  finishClaim,
  fundShared,
  policyFor,
  presignCancel,
  presignClaim,
  receivePreimageHorizon,
  type SharedVtxo,
} from '../../src/atomic/index.ts'
import { ReceiveService } from '../../packages/arkswapd/api/receive.ts'
import { SendService } from '../../packages/arkswapd/api/send.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import { ArkSigner, hrpOf } from '../../packages/arkswapd/ark/signer.ts'
import type { SwapKnobs } from '../../packages/arkswapd/config.ts'
import { startHttp } from '../../packages/arkswapd/http.ts'
import { LndClient } from '../../packages/arkswapd/lnd/client.ts'
import { InternalLightning } from '../../packages/arkswapd/lnd/internal.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'

// One arkswapd user paying another's invoice (lnd/internal.ts), end to end on
// regtest: real arkd, arkswapd's real LND, two key-only users speaking HTTP the
// way the bridge does. The payment never touches Lightning — the receive is
// funded on the send's funding, the receiver's claim reveals the preimage, and
// the send is claimed with it; the real hold invoice is cancelled, not settled.
//
// The payer funds directly here: on regtest's 2-hour batches no coin would pass
// the bridge's own VHTLC funding-life rule for an internal T (~2.1 h), which on
// mainnet is 4.46 d against the 4.75 d auto-refresh window.
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/arkswapd_internal.test.ts

const ARKD_URL = process.env.ARKSWAPD_ARKD_URL
const CERT = process.env.ARKSWAPD_LND_CERT
const MACAROON = process.env.ARKSWAPD_LND_MACAROON
const SOCKET = process.env.ARKSWAPD_LND_SOCKET ?? '127.0.0.1:10009'
const PEER = process.env.ARKSWAPD_LND_PEER_CONTAINER ?? 'lnd-peer'

const sh = (container: string, ...args: string[]) =>
  execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => !l.includes('WARN'))
    .join('\n')
    .trim()
const sha256 = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const waitFor = async <T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 60_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = await fn()
    if (v !== undefined && v !== false) return v as T
    await Bun.sleep(400)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const topUp = (address: string, amount: number) => {
  const note = sh('arkd', 'arkd', 'note', '--amount', String(amount + 1000))
  sh('arkd', 'ark', 'redeem-notes', '-n', note, '--password', 'secret')
  sh('arkd', 'ark', 'send', '--to', address, '--amount', String(amount), '--password', 'secret')
}
const payers: ChildProcess[] = []
const peerPays = (bolt11: string) => {
  payers.push(spawn('docker', ['exec', PEER, 'lncli', '--network=regtest', 'payinvoice', '--force', bolt11], { stdio: 'ignore' }))
}

const knobs: SwapKnobs = { sendWindowSecs: 3_600, receiveWindowSecs: 600, payMarginSecs: 60, blockTimeSecs: 30, sendFeePercent: 0.5 }
const PAY_WAIT_MS = 20_000

describe.skipIf(!ARKD_URL || !CERT || !MACAROON)('arkswapd: one user paying another, settled internally', () => {
  let store: SwapStore
  let lnd: LndClient
  let signer: ArkSigner
  let payer: ArkSigner
  let send: SendService
  let receive: ReceiveService
  let server: ReturnType<typeof startHttp>
  let base: string
  const log = createLogger('error')

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${base}/v1/swap/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  const receiveStatus = async (swapId: string) => (await (await fetch(`${base}/v1/swap/receive/status?swapId=${swapId}`)).json()) as any
  const sendStatus = async (swapId: string) => (await (await fetch(`${base}/v1/swap/send/status?swapId=${swapId}`)).json()) as any

  beforeAll(async () => {
    store = SwapStore.open(join(mkdtempSync(join(tmpdir(), 'arkswapd-internal-')), 'swaps.sqlite'))
    lnd = new LndClient({ socket: SOCKET, certPath: CERT!, macaroonPath: MACAROON! })
    signer = new ArkSigner(randomBytes(32), ARKD_URL!)
    payer = new ArkSigner(randomBytes(32), ARKD_URL!)
    const locks = new SwapLocks()
    const lightning = new InternalLightning({ lnd, store, fund: (id) => receive.onHoldAccepted(id), log, waitMs: PAY_WAIT_MS })
    send = new SendService({ store, signer, lnd: lightning, knobs, log, locks, emit: () => {} })
    receive = new ReceiveService({ store, signer, lnd: lightning, knobs, log, locks, emit: () => {} })
    server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, log, { send, receive })
    base = `http://127.0.0.1:${server.port}`
    // arkswapd's float funds the receives; the payer funds the sends.
    const float = (await signer.receiveAddress()).encode()
    for (let i = 0; i < 4; i++) topUp(float, 1_000)
    const wallet = (await payer.receiveAddress()).encode()
    for (let i = 0; i < 4; i++) topUp(wallet, 2_000)
    await waitFor('the float and the payer', async () =>
      (await signer.ownVtxos()).length >= 4 && (await payer.ownVtxos()).length >= 4 ? true : undefined,
    )
  }, 300_000)

  afterAll(() => {
    for (const p of payers) p.kill()
    server?.stop(true)
    receive?.close()
    lnd?.close()
    store?.close()
  })

  /** The receiver: makes P, asks for an invoice. */
  const newReceive = async (amount: number) => {
    const preimage = randomBytes(32).toString('hex')
    const user = SingleKey.fromPrivateKey(randomBytes(32))
    const init = await post('receive/init', { amount, paymentHash: sha256(preimage), userPubkey: hex.encode(await user.xOnlyPublicKey()) })
    expect(init.status).toBe(200)
    return { preimage, hash: sha256(preimage), user, swapId: init.body.swapId as string, invoice: init.body.invoice as string, script: init.body.script as string }
  }

  /** The payer, as the bridge's atomicSend: init, fund the offered script, hand it over (fund is NOT awaited). */
  const pay = async (invoice: string, amount: number) => {
    const init = await post('send/init', { invoice, userPubkey: hex.encode(await payer.xOnlyPublicKey()) })
    expect(init.status).toBe(200)
    const i = init.body
    const server = await payer.serverXOnly()
    const unroll = await payer.serverUnroll()
    const H = hex.decode((await lnd.decodeInvoice(invoice)).paymentHash)
    const self = await payer.selfScript()
    const inputOf = (c: { txid: string; vout: number; value: number }): ArkTxInput => ({ ...c, tapLeafScript: self.forfeit(), tapTree: self.encode() })
    let shared: SharedVtxo
    let presigs: unknown
    if (i.script === 'vhtlc') {
      const script = buildVhtlc({ sender: await payer.xOnlyPublicKey(), receiver: hex.decode(i.boltzPubkey), server, paymentHash: H, timeouts: { refundLocktime: i.refundLocktime, ...i.vhtlc } })
      const V = amount + i.feeSats
      const coin = (await payer.ownVtxos()).find((v) => v.value >= V + 330)!
      const outputs = [
        { script: script.pkScript, amount: BigInt(V) },
        { script: (await payer.receiveAddress()).pkScript, amount: BigInt(coin.value - V) },
      ]
      const op = await fundShared([inputOf(coin)], outputs, unroll, payer.identity, payer.ark)
      shared = { txid: op.txid, vout: op.vout, value: V, script }
    } else {
      const script = new AtomicVtxoScript({ funder: await payer.xOnlyPublicKey(), claimer: hex.decode(i.boltzPubkey), server, paymentHash: H, refundLocktime: BigInt(i.refundLocktime), exitDelay: BigInt(i.exitDelay) })
      const coin = (await payer.ownVtxos())[0]!
      const op = await fundShared([inputOf(coin)], [{ script: script.pkScript, amount: BigInt(coin.value) }], unroll, payer.identity, payer.ark)
      shared = { txid: op.txid, vout: op.vout, value: coin.value, script }
      const info = await payer.getInfo()
      const bd = BigInt(i.boltzScriptDelay)
      const claimerAddress = new DefaultVtxo.Script({ pubKey: hex.decode(i.boltzPubkey), serverPubKey: server, csvTimelock: { type: 'seconds', value: bd } }).address(hrpOf(info), server)
      const split = computeClaimSplit({ funderAddress: await payer.receiveAddress(), claimerAddress, fundingValue: coin.value, amount, dust: Number(i.dust), feeSats: i.feeSats })
      presigs = await presignClaim(shared, split.outputs, unroll, payer.identity)
    }
    const funding = post('send/fund', { swapId: i.swapId, fundingOutpoint: `${shared.txid}:${shared.vout}`, ...(presigs ? { presigs } : {}) })
    return { init: i, shared, unroll, funding }
  }

  /** The receiver's claim once funded, as the bridge does it: claim offchain with P, then /receive/settle. */
  const claim = async (r: Awaited<ReturnType<typeof newReceive>>, amount: number) => {
    const st = await waitFor('the receive funded', async () => {
      const s = await receiveStatus(r.swapId)
      return s.state === 'funded' ? s : undefined
    })
    const info = await signer.getInfo()
    const server = await signer.serverXOnly()
    const userXOnly = await r.user.xOnlyPublicKey()
    const d = BigInt(st.exitDelay)
    const ours = new DefaultVtxo.Script({ pubKey: userXOnly, serverPubKey: server, csvTimelock: { type: 'seconds', value: d } }).address(hrpOf(info), server)
    const [txid, vout] = st.fundingOutpoint.split(':')
    const { vtxos } = await signer.indexer.getVtxos({ outpoints: [{ txid, vout: Number(vout) }] })
    const unroll = await signer.serverUnroll()
    let claimTxid: string
    if (st.script === 'vhtlc') {
      const script = buildVhtlc({ sender: hex.decode(st.boltzPubkey), receiver: userXOnly, server, paymentHash: hex.decode(r.hash), timeouts: { refundLocktime: st.refundLocktime, ...st.vhtlc } })
      const shared: SharedVtxo = { txid, vout: Number(vout), value: vtxos[0]!.value, script }
      claimTxid = await claimAlone(shared, [{ script: ours.pkScript, amount: BigInt(shared.value) }], unroll, r.user, hex.decode(r.preimage), signer.ark)
    } else {
      const script = new AtomicVtxoScript({ funder: hex.decode(st.boltzPubkey), claimer: userXOnly, server, paymentHash: hex.decode(r.hash), refundLocktime: BigInt(st.refundLocktime), exitDelay: d })
      const shared: SharedVtxo = { txid, vout: Number(vout), value: vtxos[0]!.value, script }
      const funderAddress = new DefaultVtxo.Script({ pubKey: hex.decode(st.boltzPubkey), serverPubKey: server, csvTimelock: { type: 'seconds', value: BigInt(st.boltzScriptDelay) } }).address(hrpOf(info), server)
      const split = computeClaimSplit({ funderAddress, claimerAddress: ours, fundingValue: shared.value, amount, dust: Number(info.dust) })
      claimTxid = await finishClaim(shared, split.outputs, unroll, st.presigs, r.user, hex.decode(r.preimage), signer.ark)
    }
    expect((await post('receive/settle', { swapId: r.swapId, preimage: r.preimage })).body).toEqual({ settled: true })
    return claimTxid
  }

  test('dust+ (VHTLC both sides): paid without Lightning — the receiver claims, the send claims a + fee with that preimage', async () => {
    const r = await newReceive(400)
    expect(r.script).toBe('vhtlc')
    const p = await pay(r.invoice, 400)
    expect(p.init.script).toBe('vhtlc')
    expect(p.init.feeSats).toBe(2) // the send fee as for any send
    // T sized past the receive's preimage horizon, not the (shorter) LN window
    const rr = store.get(r.swapId)!
    const info = await signer.getInfo()
    const horizon = receivePreimageHorizon(policyFor(Number(info.unilateralExitDelay), info.network), {
      refundLocktime: rr.refundLocktime,
      refundNoReceiverDelaySecs: rr.vhtlc!.refundNoReceiverDelaySecs,
    })
    expect(p.init.refundLocktime).toBeGreaterThanOrEqual(horizon + knobs.payMarginSecs)
    expect(p.init.refundLocktime - Date.now() / 1000).toBeGreaterThan(knobs.sendWindowSecs)

    const receiverClaim = await claim(r, 400)
    const fund = await p.funding
    expect(fund.body).toMatchObject({ status: 'claimed', preimage: r.preimage })
    expect(store.get(r.swapId)).toMatchObject({ state: 'settled', internalSend: p.init.swapId })
    expect(await sendStatus(p.init.swapId)).toEqual({ state: 'claimed', preimage: r.preimage })
    // Lightning never saw it: the hold invoice was cancelled, LND made no payment
    expect((await lnd.lookupInvoice(r.hash)).state).toBe('CANCELED')
    expect(await lnd.trackPayment(r.hash)).toEqual({ found: false })
    // money moved: the receiver's claim, and arkswapd's a + fee from the send
    expect(receiverClaim).toMatch(/^[0-9a-f]{64}$/)
    const ours = await waitFor('our claim of the send', async () => (await signer.ownVtxos()).find((v) => v.txid === fund.body.claimTxid))
    expect(ours.value).toBe(402)
  }, 180_000)

  test('sub-dust (4-leaf both sides): the same, with the presigned splits', async () => {
    const r = await newReceive(21)
    expect(r.script).toBe('atomic4')
    const p = await pay(r.invoice, 21)
    expect(p.init.script).toBe('atomic4')
    await claim(r, 21)
    const fund = await p.funding
    expect(fund.body).toMatchObject({ status: 'claimed', preimage: r.preimage })
    expect((await lnd.lookupInvoice(r.hash)).state).toBe('CANCELED')
    expect(await lnd.trackPayment(r.hash)).toEqual({ found: false })
  }, 180_000)

  test('an invoice an outside payer already holds stays theirs: the internal send is refused before funding', async () => {
    const r = await newReceive(400)
    peerPays(r.invoice)
    await waitFor('the outside payment to fund it', async () => ((await receiveStatus(r.swapId)).state === 'funded' ? true : undefined))
    const init = await post('send/init', { invoice: r.invoice, userPubkey: hex.encode(await payer.xOnlyPublicKey()) })
    expect(init.status).toBe(400)
    expect(init.body.error).toBe('this invoice is no longer payable (funded)')
    // ...and the outside payment completes over Lightning as before
    await claim(r, 400)
    expect((await lnd.lookupInvoice(r.hash)).state).toBe('SETTLED')
  }, 180_000)

  test('a receiver who claims late: fund answers "unknown", the payer cannot cancel, and the scan claims once the receiver does', async () => {
    const r = await newReceive(400)
    const p = await pay(r.invoice, 400)
    const fund = await p.funding
    expect(fund.status).toBe(503)
    expect(fund.body.error).toContain('internal payment in flight')
    expect(store.get(p.init.swapId)?.state).toBe('ln_inflight')
    // the cancel gate refuses: our funding of the receive is out
    const outputs = [{ script: (await payer.receiveAddress()).pkScript, amount: BigInt(p.shared.value) }]
    const cancel = await post('send/cancel', {
      swapId: p.init.swapId,
      fundingOutpoint: `${p.shared.txid}:${p.shared.vout}`,
      outputs: outputs.map((o) => ({ script: hex.encode(o.script), amount: Number(o.amount) })),
      presigs: await presignCancel(p.shared, outputs, p.unroll, payer.identity),
    })
    expect(cancel.body).toEqual({ status: 'refused', error: 'payment is IN_FLIGHT' })

    await claim(r, 400)
    expect(await send.resolveInflight(p.init.swapId)).toBe('claimed')
    expect(await sendStatus(p.init.swapId)).toEqual({ state: 'claimed', preimage: r.preimage })
  }, 180_000)
})
