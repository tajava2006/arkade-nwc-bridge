import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { checkSendOffer, policyFor, receivePreimageHorizon, receiveTimeouts, sendFundingMinLifeSecs } from 'arkswap-core'
import { SendService } from '../../packages/arkswapd/api/send.ts'
import { SwapLocks } from '../../packages/arkswapd/api/http_error.ts'
import type { SwapKnobs } from '../../packages/arkswapd/config.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'
import { AUTO_REFRESH_THRESHOLD_SECONDS } from '../../src/auto_refresh'
import { MAX_ACCEPTED_SEND_WINDOW_SECS } from '../../src/atomic/send'

// /send/init for an invoice that is one of our own receives: T comes from the
// receive's preimage horizon, not a route, and must still be terms the bridge
// funds (its 96 h cap, and coins its auto-refresh keeps alive long enough).

const E = 86_016 // mainnet unilateralExitDelay
const policy = policyFor(E, 'bitcoin')
// mainnet arkswapd.json
const knobs: SwapKnobs = { sendWindowSecs: 324_000, receiveWindowSecs: 21_600, payMarginSecs: 600, blockTimeSecs: 600, sendFeePercent: 0.5 }
const INVOICE = 'lnbc12340n1ourown'
const H = 'ef'.repeat(32)
const nowSecs = () => Math.floor(Date.now() / 1000)

function setup(amount: number) {
  const store = SwapStore.open(':memory:')
  const signer = {
    getInfo: async () => ({ dust: 330n, unilateralExitDelay: BigInt(E), network: 'bitcoin', vtxoMinAmount: 1n }),
    xOnlyPublicKey: async () => randomBytes(32),
  }
  const routed: string[] = []
  const lnd = {
    decodeInvoice: async () => ({ paymentHash: H, valueSat: amount, destination: '02'.repeat(33), cltvExpiry: 607, routeHints: [] }),
    getInfo: async () => {
      routed.push('getInfo')
      return { blockHeight: 900_000 }
    },
    queryRoutes: async () => {
      routed.push('queryRoutes')
      return []
    },
  }
  const send = new SendService({
    store,
    signer: signer as never,
    lnd: lnd as never,
    knobs,
    log: createLogger('error'),
    locks: new SwapLocks(),
    emit: () => {},
  })
  // The receive as ReceiveService.init records it: VHTLC from dust up.
  const issued = nowSecs()
  const t = amount >= 330 ? receiveTimeouts(policy, issued, knobs.receiveWindowSecs) : undefined
  store.create({
    id: 'r',
    direction: 'receive',
    paymentHash: H,
    amount,
    refundLocktime: t ? t.refundLocktime : issued + knobs.receiveWindowSecs,
    userPubkey: 'bb'.repeat(32),
    invoice: INVOICE,
    vhtlc: t && { claimDelaySecs: t.claimDelaySecs, refundDelaySecs: t.refundDelaySecs, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs },
  })
  return { send, store, routed }
}

describe('/send/init for one of our own invoices', () => {
  test('T lies past the receive preimage horizon (+ pay margin), with no route asked', async () => {
    const { send, store, routed } = setup(1234)
    const r = store.get('r')!
    const offer = await send.init({ invoice: INVOICE.toUpperCase(), userPubkey: 'aa'.repeat(32) })
    const horizon = receivePreimageHorizon(policy, { refundLocktime: r.refundLocktime, refundNoReceiverDelaySecs: r.vhtlc!.refundNoReceiverDelaySecs })
    expect(offer.refundLocktime - (horizon + knobs.payMarginSecs)).toBeGreaterThanOrEqual(0)
    expect(offer.refundLocktime - (horizon + knobs.payMarginSecs)).toBeLessThanOrEqual(2)
    expect(offer.script).toBe('vhtlc')
    expect(routed).toEqual([])
    // ~91.3 h on mainnet — past the 90 h LN window, under the 96 h the bridge accepts
    const window = offer.refundLocktime - nowSecs()
    expect(window).toBeGreaterThan(knobs.sendWindowSecs)
    expect(checkSendOffer(policy, { refundLocktime: offer.refundLocktime, ...offer.vhtlc! }, {
      nowSecs: nowSecs(),
      maxWindowSecs: MAX_ACCEPTED_SEND_WINDOW_SECS,
      payMarginSecs: knobs.payMarginSecs,
      blockTimeSecs: knobs.blockTimeSecs,
    })).toEqual([])
    // and the bridge's auto-refresh keeps coins old enough to fund it (SETTINGS §1)
    expect(sendFundingMinLifeSecs(policy, window)).toBeLessThan(AUTO_REFRESH_THRESHOLD_SECONDS)
  })

  test('a sub-dust receive (4-leaf) needs only its T refund to land: a much shorter T', async () => {
    const { send, store } = setup(21)
    const offer = await send.init({ invoice: INVOICE, userPubkey: 'aa'.repeat(32) })
    const expected = store.get('r')!.refundLocktime + policy.mtpLagSecs + policy.detectBlocks * policy.slowBlockSecs + knobs.payMarginSecs
    expect(offer.refundLocktime - expected).toBeGreaterThanOrEqual(0)
    expect(offer.refundLocktime - expected).toBeLessThanOrEqual(2)
    expect(offer.refundLocktime - nowSecs()).toBeLessThan(8 * 3600)
  })

  test('the same hash under a different invoice is an outside payment, routed as before', async () => {
    const { send, routed } = setup(1234)
    await send.init({ invoice: 'lnbc12340n1someoneelse', userPubkey: 'aa'.repeat(32) })
    expect(routed).toContain('queryRoutes')
  })

  test('an invoice already being paid, or no longer open, is refused before anything is funded', async () => {
    const a = setup(1234)
    a.store.markInternal('r', 'earlier')
    expect(await a.send.init({ invoice: INVOICE, userPubkey: 'aa'.repeat(32) }).catch((e: Error) => e.message)).toBe(
      'this invoice is no longer payable (being paid)',
    )
    const b = setup(1234)
    b.store.transition('r', 'invoice_issued', 'failed')
    expect(await b.send.init({ invoice: INVOICE, userPubkey: 'aa'.repeat(32) }).catch((e: Error) => e.message)).toBe(
      'this invoice is no longer payable (failed)',
    )
    expect(b.store.getByPaymentHash(H, 'send')).toBeUndefined()
  })

  test('the window stays under the bridge cap only while the receive window does (SETTINGS: receiveWindowSecs ≤ ~10.6 h)', () => {
    const internalWindow = (receiveWindowSecs: number) => {
      const t = receiveTimeouts(policy, 0, receiveWindowSecs)
      return receivePreimageHorizon(policy, { refundLocktime: t.refundLocktime, refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs }) + knobs.payMarginSecs
    }
    expect(internalWindow(21_600)).toBe(328_816) // 91.34 h, today
    expect(internalWindow(38_384)).toBeLessThanOrEqual(MAX_ACCEPTED_SEND_WINDOW_SECS)
    expect(internalWindow(38_385)).toBeGreaterThan(MAX_ACCEPTED_SEND_WINDOW_SECS)
  })
})
