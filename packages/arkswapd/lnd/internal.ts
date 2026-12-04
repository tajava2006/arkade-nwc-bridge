import { createHash } from 'node:crypto'
import type { Logger } from '../log.ts'
import type { SwapRow, SwapStore } from '../store.ts'
import type { InvoiceSnapshot, LndClient, PayOptions, PayResult, TrackResult } from './client.ts'

// One of our users paying another's invoice: the invoice is our own hold
// invoice, so the payment is settled here instead of over Lightning — the way
// CLN settles a payment to itself. LND would route it out and back, and here it
// can't route at all: a VHTLC receive's final CLTV (R4, 607 blocks on mainnet)
// is longer than any send may lock (S2, 539 at the 90 h window).
//
// The send's funding stands in for the payer's HTLC. We claim the receive for
// that send (`internal_send`, once, while the receive is unpaid), cancel the
// real hold invoice so no outside HTLC can pay it from then on, and fund the
// receive as if LND had accepted one. The receiver's claim reveals the preimage;
// the send claims its funding with it. The send's T is sized past the latest
// that preimage can surface (receivePreimageHorizon, at /send/init).
//
// Everything above this layer — the send's pay and resolve, the cancel gate,
// the scanner, the on-chain executor — keeps asking "LND", and gets the answer
// LND would give for a payment that settles locally, read off the two rows:
//
//   payment (the send):   IN_FLIGHT while the receive is unpaid or funded,
//                         SUCCEEDED once it settled with the preimage, FAILED
//                         once it can't (never funded, or refunded to us).
//   invoice (the receive): ACCEPTED while claimed but not yet funded — a restart
//                         funds it (F14/F15) instead of failing on the cancelled
//                         real invoice.
//
// The real hold invoice is never settled for an internal payment, only
// cancelled: one payer per invoice, and it is the send that pays.

export type Lightning = Pick<
  LndClient,
  | 'decodeInvoice'
  | 'getInfo'
  | 'queryRoutes'
  | 'sendPayment'
  | 'trackPayment'
  | 'addHoldInvoice'
  | 'lookupInvoice'
  | 'settleHoldInvoice'
  | 'cancelHoldInvoice'
  | 'subscribeSingleInvoice'
>

/** BOLT11 is bech32: one invoice, either case. */
export const sameInvoice = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase()

/**
 * How long an internal pay waits for the receiver's claim before answering
 * "outcome unknown" (the send stays ln_inflight; the scanner finishes it). A
 * receiver online claims in seconds — this only bounds an open request.
 */
export const INTERNAL_PAY_WAIT_MS = 60_000
const POLL_MS = 250

const sha256Hex = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')

const payment = (status: 'IN_FLIGHT' | 'SUCCEEDED' | 'FAILED', preimage = '', failureReason = ''): TrackResult => ({
  found: true,
  payment: { status, preimage, feeMsat: 0n, failureReason, htlcs: status === 'IN_FLIGHT' ? [{ status: 'IN_FLIGHT' }] : [] },
})

export interface InternalDeps {
  lnd: Lightning
  store: SwapStore
  /** Fund a receive whose invoice is now paid (ReceiveService.onHoldAccepted). */
  fund: (receiveId: string) => Promise<void>
  log: Logger
  waitMs?: number
}

export class InternalLightning implements Lightning {
  constructor(private readonly d: InternalDeps) {}

  decodeInvoice: Lightning['decodeInvoice'] = (bolt11) => this.d.lnd.decodeInvoice(bolt11)
  getInfo: Lightning['getInfo'] = () => this.d.lnd.getInfo()
  queryRoutes: Lightning['queryRoutes'] = (...a) => this.d.lnd.queryRoutes(...a)
  addHoldInvoice: Lightning['addHoldInvoice'] = (req) => this.d.lnd.addHoldInvoice(req)
  cancelHoldInvoice: Lightning['cancelHoldInvoice'] = (hash) => this.d.lnd.cancelHoldInvoice(hash)
  subscribeSingleInvoice: Lightning['subscribeSingleInvoice'] = (...a) => this.d.lnd.subscribeSingleInvoice(...a)

  /** The receive this hash's send pays internally, with that send — once the receive is claimed for it. */
  private pair(paymentHash: string): { send: SwapRow; receive: SwapRow } | undefined {
    const receive = this.d.store.getByPaymentHash(paymentHash, 'receive')
    if (!receive?.internalSend) return undefined
    const send = this.d.store.get(receive.internalSend)
    return send ? { send, receive } : undefined
  }

  async sendPayment(bolt11: string, opts: PayOptions): Promise<PayResult> {
    const { paymentHash } = await this.d.lnd.decodeInvoice(bolt11)
    const receive = this.d.store.getByPaymentHash(paymentHash, 'receive')
    if (!receive || !sameInvoice(receive.invoice, bolt11)) return this.d.lnd.sendPayment(bolt11, opts)
    const send = this.d.store.getByPaymentHash(paymentHash, 'send')
    if (!send) throw new Error(`internal pay ${paymentHash}: no send swap for it`)

    // Only an invoice nobody else is paying: an outside HTLC already held (or
    // settled) keeps it — LND refuses a second payment the same way.
    const real = await this.d.lnd.lookupInvoice(paymentHash)
    if (real.state !== 'OPEN' || !this.d.store.markInternal(receive.id, send.id)) {
      const why = real.state === 'OPEN' ? receive.state : real.state.toLowerCase()
      return { status: 'FAILED', failureReason: `our own invoice is no longer payable (${why})` }
    }
    this.d.log.info(`internal pay: send ${send.id} pays receive ${receive.id} (${receive.amount} sats), no Lightning`)
    // From here the claim on the row decides, so a failure below only delays:
    // settleHoldInvoice cancels again, and the scanner funds an unfunded claim.
    await this.d.lnd.cancelHoldInvoice(paymentHash)
    await this.d.fund(receive.id).catch((e: Error) => this.d.log.warn(`internal pay: funding receive ${receive.id}: ${e.message} — the scanner retries`))

    const until = Date.now() + (this.d.waitMs ?? INTERNAL_PAY_WAIT_MS)
    for (;;) {
      const t = await this.trackPayment(paymentHash)
      if (t.found && t.payment.status === 'SUCCEEDED') return { status: 'SUCCEEDED', preimage: t.payment.preimage, feeMsat: 0n }
      if (t.found && t.payment.status === 'FAILED') return { status: 'FAILED', failureReason: t.payment.failureReason }
      if (Date.now() >= until) throw new Error('internal payment in flight — the receiver has not claimed yet')
      await Bun.sleep(POLL_MS)
    }
  }

  async trackPayment(paymentHash: string, untilFinal = false): Promise<TrackResult> {
    const p = this.pair(paymentHash)
    if (!p) return this.d.lnd.trackPayment(paymentHash, untilFinal)
    const { send, receive } = p
    if (send.state === 'claimed') return payment('SUCCEEDED', send.preimage!)
    if (send.state !== 'ln_inflight') return payment('FAILED', '', `internal payment ${send.state}`)
    switch (receive.state) {
      case 'settled':
        return payment('SUCCEEDED', receive.preimage!)
      case 'invoice_issued':
      case 'funded':
        return payment('IN_FLIGHT')
      default:
        return payment('FAILED', '', `the receive ${receive.state} unpaid`)
    }
  }

  async lookupInvoice(paymentHash: string): Promise<InvoiceSnapshot> {
    const p = this.pair(paymentHash)
    if (p?.receive.state === 'invoice_issued' && p.send.state === 'ln_inflight') {
      return { state: 'ACCEPTED', paymentRequest: p.receive.invoice ?? '', htlcs: [] }
    }
    return this.d.lnd.lookupInvoice(paymentHash)
  }

  /** An internally paid receive is settled on its row alone; the real invoice only gets cancelled (again — idempotent). */
  async settleHoldInvoice(preimage: string): Promise<void> {
    const hash = sha256Hex(preimage)
    if (!this.d.store.getByPaymentHash(hash, 'receive')?.internalSend) return this.d.lnd.settleHoldInvoice(preimage)
    await this.d.lnd.cancelHoldInvoice(hash)
  }
}
