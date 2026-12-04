import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { lnPaymentIsDead } from '../../packages/arkswapd/cancel_gate.ts'
import type { InvoiceState, PayResult } from '../../packages/arkswapd/lnd/client.ts'
import { InternalLightning, sameInvoice, type Lightning } from '../../packages/arkswapd/lnd/internal.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { SwapStore } from '../../packages/arkswapd/store.ts'

// A payment from one of our users to another settles on the two swap rows,
// never over Lightning (packages/arkswapd/lnd/internal.ts). The fake LND below
// holds one real hold invoice and records every call that reaches it.

const preimage = '42'.repeat(32)
const H = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
const INVOICE = 'lnbcrt12340n1internal'
const OUTSIDE = 'lnbcrt5u1outside'
const OUTSIDE_HASH = 'cd'.repeat(32)

function setup(opts: { real?: InvoiceState; waitMs?: number; floatEmpty?: boolean } = {}) {
  const calls: string[] = []
  let real: InvoiceState = opts.real ?? 'OPEN'
  const lnd = {
    decodeInvoice: async (b: string) => ({ paymentHash: b.toLowerCase() === INVOICE.toLowerCase() ? H : OUTSIDE_HASH }),
    lookupInvoice: async () => ({ state: real, paymentRequest: INVOICE, htlcs: [] }),
    cancelHoldInvoice: async () => {
      calls.push('cancel')
      if (real !== 'SETTLED') real = 'CANCELED'
    },
    settleHoldInvoice: async () => {
      calls.push('settle')
      real = 'SETTLED'
    },
    sendPayment: async (): Promise<PayResult> => {
      calls.push('pay')
      return { status: 'FAILED', failureReason: 'no route' }
    },
    trackPayment: async () => {
      calls.push('track')
      return { found: false } as const
    },
  } as unknown as Lightning
  const store = SwapStore.open(':memory:')
  // ReceiveService.onHoldAccepted: funds the receive, or — no coins — fails it.
  const fund = async (id: string) => {
    calls.push(`fund ${id}`)
    if (opts.floatEmpty) store.transition(id, 'invoice_issued', 'failed')
    else store.transition(id, 'invoice_issued', 'funded', { fundingOutpoint: 'aa:0', fundingValue: 1234 })
  }
  const lightning = new InternalLightning({ lnd, store, fund, log: createLogger('error'), waitMs: opts.waitMs ?? 2_000 })
  const base = { amount: 1234, refundLocktime: 1_900_000_000, userPubkey: 'aa'.repeat(32), paymentHash: H }
  store.create({ ...base, id: 'r', direction: 'receive', invoice: INVOICE })
  store.create({ ...base, id: 's', direction: 'send', invoice: INVOICE.toUpperCase() })
  store.transition('s', 'init', 'funded')
  store.transition('s', 'funded', 'ln_inflight')
  /** The receiver's claim, as ReceiveService.settleWith runs it. */
  const claim = async () => {
    await lightning.settleHoldInvoice(preimage)
    store.transition('r', 'funded', 'settled', { preimage })
  }
  return { lightning, store, calls, claim, realState: () => real }
}

describe('InternalLightning', () => {
  test('a BOLT11 is the same invoice in either case', () => {
    expect(sameInvoice('lnbc1abc', 'LNBC1ABC')).toBe(true)
    expect(sameInvoice('lnbc1abc', 'lnbc1abd')).toBe(false)
    expect(sameInvoice(null, 'lnbc1abc')).toBe(false)
  })

  test('an outside invoice goes to LND untouched', async () => {
    const { lightning, calls } = setup()
    expect(await lightning.sendPayment(OUTSIDE, { cltvLimit: 500, feeLimitSat: 121 })).toEqual({ status: 'FAILED', failureReason: 'no route' })
    expect(await lightning.trackPayment(OUTSIDE_HASH)).toEqual({ found: false })
    expect(calls).toEqual(['pay', 'track'])
  })

  test('our own invoice: the receive is claimed for the send, the real invoice cancelled, funded — and the claim pays the send', async () => {
    const { lightning, store, calls, claim, realState } = setup()
    const paying = lightning.sendPayment(INVOICE.toUpperCase(), { cltvLimit: 1, feeLimitSat: 0 })
    await Bun.sleep(50)
    expect(store.get('r')).toMatchObject({ internalSend: 's', state: 'funded' })
    expect(calls).toEqual(['cancel', 'fund r'])
    // in flight until the receiver claims: the cancel gate refuses
    expect(await lnPaymentIsDead(lightning, H)).toEqual({ dead: false, reason: 'payment is IN_FLIGHT' })
    await claim()
    expect(await paying).toEqual({ status: 'SUCCEEDED', preimage, feeMsat: 0n })
    // the real hold invoice was cancelled, never settled, and LND paid nothing
    expect(realState()).toBe('CANCELED')
    expect(calls).not.toContain('settle')
    expect(calls).not.toContain('pay')
    expect(calls.filter((c) => c === 'track')).toEqual([])
  })

  test('an invoice an outside HTLC already holds stays theirs: the send fails, nothing is touched', async () => {
    const { lightning, store, calls } = setup({ real: 'ACCEPTED' })
    const r = await lightning.sendPayment(INVOICE, { cltvLimit: 1, feeLimitSat: 0 })
    expect(r).toEqual({ status: 'FAILED', failureReason: 'our own invoice is no longer payable (accepted)' })
    expect(store.get('r')?.internalSend).toBeNull()
    expect(calls).toEqual([])
    // and its settle is LND's, as before
    await lightning.settleHoldInvoice(preimage)
    expect(calls).toEqual(['settle'])
  })

  test('an expired invoice is not payable either', async () => {
    const { lightning } = setup({ real: 'CANCELED' })
    expect(await lightning.sendPayment(INVOICE, { cltvLimit: 1, feeLimitSat: 0 })).toEqual({
      status: 'FAILED',
      failureReason: 'our own invoice is no longer payable (canceled)',
    })
  })

  test('a receiver who never claims: the pay answers "unknown", the payment stays in flight until our refund, then fails', async () => {
    const { lightning, store } = setup({ waitMs: 300 })
    expect(await lightning.sendPayment(INVOICE, { cltvLimit: 1, feeLimitSat: 0 }).catch((e: Error) => e.message)).toBe(
      'internal payment in flight — the receiver has not claimed yet',
    )
    expect((await lightning.trackPayment(H)) as unknown).toMatchObject({ found: true, payment: { status: 'IN_FLIGHT' } })
    expect((await lnPaymentIsDead(lightning, H)).dead).toBe(false)
    // past the receive's T we take our funding back; only then may the payer cancel
    store.transition('r', 'funded', 'refund_wait')
    expect((await lightning.trackPayment(H)) as unknown).toMatchObject({ found: true, payment: { status: 'FAILED' } })
    expect(await lnPaymentIsDead(lightning, H)).toEqual({ dead: true, reason: 'payment terminally failed' })
  })

  test('a receive the float cannot fund fails the payment', async () => {
    const { lightning } = setup({ floatEmpty: true })
    expect(await lightning.sendPayment(INVOICE, { cltvLimit: 1, feeLimitSat: 0 })).toEqual({
      status: 'FAILED',
      failureReason: 'the receive failed unpaid',
    })
  })

  test('claimed but unfunded (a crash in between): the invoice reads ACCEPTED, so the resume scan funds it', async () => {
    const { lightning, store, realState } = setup()
    store.markInternal('r', 's')
    await lightning.cancelHoldInvoice(H)
    expect(realState()).toBe('CANCELED')
    expect((await lightning.lookupInvoice(H)).state).toBe('ACCEPTED')
    // once funded, the real invoice answers again
    store.transition('r', 'invoice_issued', 'funded')
    expect((await lightning.lookupInvoice(H)).state).toBe('CANCELED')
  })

  test('the send settled on its own row: claimed reads SUCCEEDED with its preimage, failed reads FAILED', async () => {
    const { lightning, store } = setup()
    store.markInternal('r', 's')
    store.transition('s', 'ln_inflight', 'claimed', { preimage })
    expect((await lightning.trackPayment(H)) as unknown).toMatchObject({ payment: { status: 'SUCCEEDED', preimage } })

    const other = setup()
    other.store.markInternal('r', 's')
    other.store.transition('s', 'ln_inflight', 'failed')
    expect((await other.lightning.trackPayment(H)) as unknown).toMatchObject({ payment: { status: 'FAILED' } })
  })
})
