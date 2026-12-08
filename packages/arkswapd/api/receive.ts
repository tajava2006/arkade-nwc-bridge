import { createHash, randomBytes } from 'node:crypto'
import { hex } from '@scure/base'
import { DefaultVtxo, getAllNormalizedVtxos, type ArkTxInput } from '@arkade-os/sdk'
import {
  AtomicVtxoScript,
  buildVhtlc,
  computeClaimSplit,
  freshTxidAttempts,
  fundShared,
  isBlocktimeLocked,
  isEligibleFundingInput,
  policyFor,
  presignClaim,
  receiveFundingMarginSecs,
  receiveTimeouts,
  refundSpend,
  selectFundingInputs,
  SwapDirection,
  usesVhtlc,
  type AtomicOutput,
  type SharedVtxo,
  type SwapScript,
  type VhtlcPolicy,
} from 'arkswap-core'
import { selectSpendInputs } from 'arkswap-core'
import { extractPreimageFromClaim } from '../preimage.ts'
import type { SwapKnobs } from '../config.ts'
import { hrpOf, type ArkSigner } from '../ark/signer.ts'
import type { LndClient } from '../lnd/client.ts'
import type { Logger } from '../log.ts'
import { DuplicatePaymentHash, type SwapRow, type SwapStore } from '../store.ts'
import { badRequest, HttpError, validateArgs, xOnlyHex, type SwapLocks } from './http_error.ts'
import { FloatLock } from '../float.ts'

// Atomic RECEIVE (LN → ARK), server side — every bridge receive, sub-dust or
// not (D10: the solver's hold invoice cannot carry a NIP-57 description
// hash; this one can). We are the FUNDER: we issue a HOLD invoice for the
// payer, and once their HTLC is held we fund the swap script from our own
// float. The user claims with the preimage; we settle the hold invoice with
// it. Request/response shapes are the Boltz fork's.
//
// Two scripts (arkswap-core PROTOCOL.md). a ≥ dust rides the SDK's VHTLC: we
// fund exactly a (change back to us in the funding tx), there is no presig,
// and the user's unilateralClaim leaf beats our own — so neither we nor the
// arkd signer can take a payment the user has proved. Its T and the hold
// invoice's CLTV are sized by vhtlc.ts (R1, R4). Sub-dust keeps the 4-leaf
// (we presign the split), whose exposure is < dust.
//
// Added over the fork: init refuses when the float cannot fund this amount
// right now, and an accepted HTLC we provably cannot fund is cancelled at once
// — the fork held the payer's HTLC until LND timed it out.

const nowSecs = () => Math.floor(Date.now() / 1000)
const sha256Hex = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const timelockType = (v: bigint): 'seconds' | 'blocks' => (v >= 512n ? 'seconds' : 'blocks')

/**
 * Blocks added to the hold invoice's final CLTV beyond the receive window, so
 * the payer's held HTLC outlives T instead of being cancelled back by LND
 * first — a claim after that would hand us a preimage with nothing to settle
 * (F10). Comfortably past LND's ~10-block pre-timeout cancel-back.
 */
export const RECEIVE_CLTV_BUFFER_BLOCKS = 18

export const receiveFinalCltv = (knobs: Pick<SwapKnobs, 'receiveWindowSecs' | 'blockTimeSecs'>): number =>
  Math.ceil(knobs.receiveWindowSecs / knobs.blockTimeSecs) + RECEIVE_CLTV_BUFFER_BLOCKS

/** How long a refund submit gets to show up as spent before we call its txid poisoned. */
const REGISTER_CHECKS = 8
const REGISTER_INTERVAL_MS = 1_000

export interface ReceiveDeps {
  store: SwapStore
  signer: ArkSigner
  lnd: Pick<LndClient, 'addHoldInvoice' | 'lookupInvoice' | 'settleHoldInvoice' | 'cancelHoldInvoice' | 'subscribeSingleInvoice'>
  knobs: SwapKnobs
  log: Logger
  locks: SwapLocks
  /** Serializes coin picking with the float's renewal (float.ts); one per process. */
  floatLock?: FloatLock
  emit: (swapId: string, state: string) => void
}

/** Why the float cannot fund: the two causes need opposite remedies (top up vs. a shorter window). */
class NoFunding extends Error {}

export class ReceiveService {
  private readonly subscriptions = new Map<string, { stop: () => void; timer: ReturnType<typeof setTimeout> }>()
  // Funded receives spent by something that carries no matching preimage —
  // logged once each so a persistent oddity does not spam every pass.
  private readonly loggedUnharvestable = new Set<string>()

  private readonly floatLock: FloatLock

  constructor(private readonly d: ReceiveDeps) {
    this.floatLock = d.floatLock ?? new FloatLock()
  }

  close(): void {
    for (const { stop, timer } of this.subscriptions.values()) {
      clearTimeout(timer)
      stop()
    }
    this.subscriptions.clear()
  }

  private async policy(): Promise<VhtlcPolicy> {
    const info = await this.d.signer.getInfo()
    return policyFor(Number(info.unilateralExitDelay), info.network)
  }

  /**
   * A VHTLC receive's coins: exactly `amount` out (change 0 or ≥ dust), from
   * coins whose batch outlives T by an unroll (R2) — the user checks that before
   * claiming, and would refuse. Depth is not capped (maxChainDepth).
   */
  private async vhtlcFundingFor(amount: number, refundLocktime: number) {
    const { signer } = this.d
    const dust = Number((await signer.getInfo()).dust)
    const p = await this.policy()
    const args = { dust, refundLocktime: BigInt(refundLocktime), marginSecs: receiveFundingMarginSecs(p) }
    const own = await signer.ownVtxos()
    const eligible = own.filter((v) => isEligibleFundingInput(v, args).eligible)
    const picked = selectSpendInputs(eligible, { target: amount, changeDust: dust, exitCostOf: () => 0 })
    if (picked.length > 0) return picked
    if (own.length === 0) throw new NoFunding('the arkswapd float holds no vtxo — top up the address logged at boot')
    const reasons = [...new Set(own.map((v) => isEligibleFundingInput(v, args).reason ?? 'eligible'))]
    throw new NoFunding(
      `no float coins fund ${amount} sats here: they must outlive T by ${args.marginSecs}s ` +
        `and total exactly ${amount} or at least ${amount + dust}. Per-vtxo: ${reasons.join(' | ')}`,
    )
  }

  private async fundingFor(amount: number, refundLocktime: number) {
    const { signer, knobs } = this.d
    const dust = Number((await signer.getInfo()).dust)
    const args = { dust, refundLocktime: BigInt(refundLocktime), marginSecs: knobs.payMarginSecs }
    const own = await signer.ownVtxos()
    const picked = selectFundingInputs(own, { ...args, amount })
    if (picked.length > 0) return picked
    if (own.length === 0) throw new NoFunding('the arkswapd float holds no vtxo — top up the address logged at boot')
    const usable = own.filter((v) => isEligibleFundingInput(v, args).eligible).reduce((n, v) => n + v.value, 0)
    if (usable > 0 && usable < amount + dust) {
      throw new NoFunding(
        `the float's usable vtxos hold ${usable} sats; ${amount} sats needs ${amount + dust} (amount + dust) — top up the address logged at boot`,
      )
    }
    const reasons = [...new Set(own.map((v) => isEligibleFundingInput(v, args).reason ?? 'eligible'))]
    throw new NoFunding(
      `the float holds ${own.length} vtxo(s) but none can fund ${amount} sats here (needs > ` +
        `${knobs.receiveWindowSecs + knobs.payMarginSecs}s of batch life left: receive window + pay margin). ` +
        `Per-vtxo: ${reasons.join(' | ')}`,
    )
  }

  async init(body: unknown) {
    const args = validateArgs(body, [
      { name: 'amount', type: 'number' },
      { name: 'paymentHash', type: 'string' },
      { name: 'userPubkey', type: 'string' },
      { name: 'descriptionHash', type: 'string', optional: true },
      { name: 'description', type: 'string', optional: true },
    ])
    const a = args.amount as number
    const paymentHash = String(args.paymentHash).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(paymentHash)) throw badRequest('invalid parameter: paymentHash')
    const descriptionHash = args.descriptionHash as string | undefined
    if (descriptionHash !== undefined && !/^[0-9a-fA-F]{64}$/.test(descriptionHash)) throw badRequest('invalid parameter: descriptionHash')
    const description = args.description as string | undefined
    if (description !== undefined && Buffer.byteLength(description) > 639) throw badRequest('invalid parameter: description (max 639 bytes)')
    if (description !== undefined && descriptionHash !== undefined) throw badRequest('give description or descriptionHash, not both')
    const userPubkey = xOnlyHex('userPubkey', args.userPubkey)
    const { signer, store, knobs, lnd } = this.d

    const info = await signer.getInfo()
    if (!Number.isInteger(a) || a <= 0) throw badRequest(`amount ${a} is not a positive whole number of sats`)

    // Idempotent init (F17): the same payment hash with its hold invoice still
    // unpaid returns that invoice instead of minting a second one.
    const prior = store.getByPaymentHash(paymentHash, 'receive')
    if (prior) {
      if (prior.state === 'invoice_issued' && prior.invoice && !prior.internalSend) {
        return { swapId: prior.id, invoice: prior.invoice, script: prior.vhtlc ? 'vhtlc' : 'atomic4' }
      }
      throw badRequest(`payment hash already has an atomic swap (${prior.state})`)
    }

    // The invoice stays payable for receiveWindowSecs. A 4-leaf receive's T is
    // that; a VHTLC's T adds the window an on-chain claim needs after a late
    // payment (R1), and the hold invoice outlives a claim made d_s after an
    // unroll begun at T (R4).
    const window = knobs.receiveWindowSecs
    const now = nowSecs()
    const t = usesVhtlc(SwapDirection.Receive, a, 0, Number(info.dust)) ? receiveTimeouts(await this.policy(), now, window) : undefined
    const refundLocktime = t ? t.refundLocktime : now + window
    try {
      await (t ? this.vhtlcFundingFor(a, refundLocktime) : this.fundingFor(a, refundLocktime))
    } catch (e) {
      if (!(e instanceof NoFunding)) throw e
      // The why (which coins, how much) is the operator's: this API is public,
      // and the float's shape is nobody else's business.
      this.d.log.warn(`receive of ${a} sats refused, cannot fund it: ${e.message}`)
      throw new HttpError(503, 'cannot take this receive right now')
    }

    const invoice = await lnd.addHoldInvoice({
      valueSat: a,
      paymentHash,
      cltvExpiry: t ? t.finalCltvBlocks : receiveFinalCltv(knobs),
      expirySecs: window,
      // BOLT11 carries a description or its hash, never both: a zap's hash
      // must stand alone for the NIP-57 receipt to verify.
      ...(descriptionHash !== undefined ? { descriptionHash } : { memo: description ?? '' }),
    })
    const id = randomBytes(16).toString('hex')
    try {
      store.create({
        id,
        direction: 'receive',
        paymentHash,
        amount: a,
        refundLocktime,
        userPubkey,
        selfDelay: info.unilateralExitDelay,
        invoice,
        vhtlc: t && {
          claimDelaySecs: t.claimDelaySecs,
          refundDelaySecs: t.refundDelaySecs,
          refundNoReceiverDelaySecs: t.refundNoReceiverDelaySecs,
        },
      })
    } catch (e) {
      if (e instanceof DuplicatePaymentHash) throw badRequest(`payment hash already has an atomic swap: ${e.message}`)
      throw e
    }
    this.d.emit(id, 'invoice_issued')
    this.watch(id, paymentHash, window)
    return { swapId: id, invoice, script: t ? 'vhtlc' : 'atomic4' }
  }

  /**
   * In-process fast path: fund the moment the payer's HTLC is held. The
   * subscription is dropped once the invoice can no longer be paid so unpaid
   * invoices (common for zaps) do not leak streams (F14); the periodic
   * invoice_issued scan is the durable backstop across restarts.
   */
  private watch(swapId: string, paymentHash: string, windowSecs: number) {
    const stop = this.d.lnd.subscribeSingleInvoice(
      paymentHash,
      (inv) => {
        if (inv.state !== 'ACCEPTED') return
        this.unwatch(swapId)
        this.onHoldAccepted(swapId).catch((e) => this.d.log.error(`receive ${swapId}: funding failed: ${(e as Error).message}`))
      },
      () => this.unwatch(swapId),
    )
    const timer = setTimeout(() => this.unwatch(swapId), (windowSecs + 60) * 1000)
    timer.unref?.()
    this.subscriptions.set(swapId, { stop, timer })
  }

  private unwatch(swapId: string) {
    const sub = this.subscriptions.get(swapId)
    if (!sub) return
    this.subscriptions.delete(swapId)
    clearTimeout(sub.timer)
    sub.stop()
  }

  /** Fund + presign once the payer's HTLC is held. Idempotent: no-op unless still invoice_issued. */
  async onHoldAccepted(swapId: string): Promise<void> {
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) return // the listener and the resume scan both call this (F14)
    try {
      const swap = this.d.store.get(swapId)
      if (!swap || swap.direction !== 'receive' || swap.state !== 'invoice_issued') return
      await this.fundHeld(swap)
    } finally {
      release()
    }
  }

  private async fundHeld(swap: SwapRow): Promise<void> {
    const { signer, store, lnd } = this.d
    const info = await signer.getInfo()
    const server = await signer.serverXOnly()
    const delay = swap.selfDelay!
    const user = hex.decode(swap.userPubkey)
    const script = this.sharedScript(swap, server, await signer.xOnlyPublicKey())
    const unroll = await signer.serverUnroll()

    // Crash window (F15): a funding that landed before we recorded it is adopted,
    // never funded twice. The shared script is unique per swap, so any coin on it is ours.
    const existing = (await getAllNormalizedVtxos(signer.indexer, [hex.encode(script.pkScript)], { spendableOnly: true }))[0]
    let shared: SharedVtxo
    if (existing) {
      shared = { txid: existing.txid, vout: existing.vout, value: existing.value, script }
    } else {
      let outpoint: { txid: string; vout: number } | undefined
      let value = 0
      try {
        // Pick and spend under the float lock: a renewal round or another
        // receive must not take the same coins between selection and submit.
        ;({ outpoint, value } = await this.floatLock.run(async () => {
          const funding = swap.vhtlc
            ? await this.vhtlcFundingFor(swap.amount, swap.refundLocktime)
            : await this.fundingFor(swap.amount, swap.refundLocktime)
          const self = await signer.selfScript(delay)
          const inputs: ArkTxInput[] = funding.map((f) => ({
            txid: f.txid,
            vout: f.vout,
            value: f.value,
            tapLeafScript: self.forfeit(),
            tapTree: self.encode(),
          }))
          const total = funding.reduce((n, f) => n + f.value, 0)
          // 4-leaf: spent WHOLE — the shared value is the picked total and the
          // excess comes back to us in the claim split. VHTLC: exactly a, the
          // change back to us here (the shared output stays first, vout 0).
          const outputs: AtomicOutput[] = swap.vhtlc
            ? [
                { script: script.pkScript, amount: BigInt(swap.amount) },
                ...(total > swap.amount ? [{ script: (await signer.receiveAddress(delay)).pkScript, amount: BigInt(total - swap.amount) }] : []),
              ]
            : [{ script: script.pkScript, amount: BigInt(total) }]
          const op = await fundShared(inputs, outputs, unroll, signer.identity, signer.ark)
          return { outpoint: op, value: swap.vhtlc ? swap.amount : total }
        }))
      } catch (e) {
        if (!(e instanceof NoFunding)) throw e
        // Provably unfundable: hand the payer their HTLC back now instead of
        // holding it until LND times it out.
        await lnd.cancelHoldInvoice(swap.paymentHash)
        store.transition(swap.id, 'invoice_issued', 'failed')
        this.d.emit(swap.id, 'failed')
        this.d.log.warn(`receive ${swap.id}: cannot fund, hold invoice cancelled: ${e.message}`)
        return
      }
      shared = { txid: outpoint!.txid, vout: outpoint!.vout, value, script }
    }

    // 4-leaf only: presign the split. The VHTLC's claim leaf is the user + the
    // server + the preimage — nothing of ours to give.
    let presigs: string | null = null
    if (!swap.vhtlc) {
      const userAddress = new DefaultVtxo.Script({
        pubKey: user,
        serverPubKey: server,
        csvTimelock: { type: timelockType(delay), value: delay },
      }).address(hrpOf(info), server)
      const split = computeClaimSplit({
        funderAddress: await signer.receiveAddress(delay),
        claimerAddress: userAddress,
        fundingValue: shared.value,
        amount: swap.amount,
        dust: Number(info.dust),
      })
      presigs = JSON.stringify(await presignClaim(shared, split.outputs, unroll, signer.identity))
    }
    store.transition(swap.id, 'invoice_issued', 'funded', {
      fundingOutpoint: `${shared.txid}:${shared.vout}`,
      fundingValue: shared.value,
      presigs,
    })
    // The latency-critical update: the user's claim starts the moment this lands.
    this.d.emit(swap.id, 'funded')
    this.d.log.info(`receive ${swap.id}: funded ${shared.txid}:${shared.vout} (${shared.value} sats)${presigs ? ' + presigned' : ' (VHTLC)'}`)
  }

  /**
   * A receive still invoice_issued (the listener is in-memory, so a restart or
   * a failed funding leaves a held invoice with nothing behind it — F14):
   * ACCEPTED → fund now, CANCELED → the payer was refunded, terminal.
   */
  async resumeInvoiceIssued(swapId: string): Promise<void> {
    const swap = this.d.store.get(swapId)
    if (!swap || swap.direction !== 'receive' || swap.state !== 'invoice_issued') return
    let state: string
    try {
      state = (await this.d.lnd.lookupInvoice(swap.paymentHash)).state
    } catch {
      return // LND silent — next pass
    }
    if (state === 'ACCEPTED') {
      await this.onHoldAccepted(swapId)
    } else if (state === 'CANCELED') {
      const release = this.d.locks.tryAcquire(swapId)
      if (!release) return
      try {
        if (this.d.store.transition(swapId, 'invoice_issued', 'failed')) {
          this.d.emit(swapId, 'failed')
          this.d.log.info(`receive ${swapId}: hold invoice cancelled or expired before funding → failed`)
        }
      } finally {
        release()
      }
    }
  }

  /** The receive's script from its row: the VHTLC when it carries delays, else the 4-leaf. */
  private sharedScript(swap: SwapRow, server: Uint8Array, funder: Uint8Array): SwapScript {
    if (swap.vhtlc) {
      return buildVhtlc({
        sender: funder,
        receiver: hex.decode(swap.userPubkey),
        server,
        paymentHash: hex.decode(swap.paymentHash),
        timeouts: { refundLocktime: swap.refundLocktime, ...swap.vhtlc },
      })
    }
    return new AtomicVtxoScript({
      funder,
      claimer: hex.decode(swap.userPubkey),
      server,
      paymentHash: hex.decode(swap.paymentHash),
      refundLocktime: BigInt(swap.refundLocktime),
      exitDelay: swap.selfDelay!,
    })
  }

  /** spentBy of the shared vtxo, or undefined while unspent (arkd serves "" for unspent). */
  private async sharedSpentBy(swap: SwapRow): Promise<string | undefined> {
    const [txid, vout] = swap.fundingOutpoint!.split(':')
    const { vtxos } = await this.d.signer.indexer.getVtxos({ outpoints: [{ txid: txid!, vout: Number(vout) }] })
    const spentBy = vtxos.find((v) => v.txid === txid && v.vout === Number(vout))?.spentBy
    return spentBy ? spentBy : undefined
  }

  /**
   * One pass over a funded receive. One read of the shared vtxo decides:
   *  - spent by the user's claim → harvest the preimage from that tx and settle
   *    ourselves (F1). Never wait for /receive/settle: a receiver who withholds
   *    it would take `a` for free.
   *  - unspent and chain MTP past T → refund our funding, then release the
   *    payer (F2). Wall clock is not the clock arkd enforces; an early submit is
   *    rejected and poisons its txid.
   *  - otherwise nothing yet. An unknown MTP refunds nothing.
   */
  async resumeFunded(swapId: string, mtp: number | undefined): Promise<void> {
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) return
    try {
      const swap = this.d.store.get(swapId)
      if (!swap || swap.direction !== 'receive' || swap.state !== 'funded') return
      const spentBy = await this.sharedSpentBy(swap)
      if (spentBy) return await this.harvest(swap, spentBy)
      if (mtp !== undefined && mtp > swap.refundLocktime) await this.refund(swap)
    } finally {
      release()
    }
  }

  private async harvest(swap: SwapRow, spentBy: string): Promise<void> {
    const [txid, vout] = swap.fundingOutpoint!.split(':')
    const { txs } = await this.d.signer.indexer.getVirtualTxs([spentBy])
    const preimage = extractPreimageFromClaim(txs, spentBy, { txid: txid!, vout: Number(vout) }, Buffer.from(swap.paymentHash, 'hex'))
    if (!preimage) {
      if (!this.loggedUnharvestable.has(swap.id)) {
        this.loggedUnharvestable.add(swap.id)
        this.d.log.warn(`receive ${swap.id}: shared vtxo spent by ${spentBy} with no matching preimage — not settling`)
      }
      return
    }
    await this.settleWith(swap.id, preimage.toString('hex'))
    this.d.log.info(`receive ${swap.id}: settled from the preimage in the user's claim ${spentBy}`)
  }

  /**
   * Refund the shared vtxo to us through the refund leaf. arkd's ACK is not
   * registration: only the indexer dropping the shared outpoint proves the
   * spend landed. An ACK that never registers means a poisoned txid, so the
   * next attempt re-mints one by splitting the same total differently.
   */
  private async refund(swap: SwapRow): Promise<void> {
    const { signer, store } = this.d
    const info = await signer.getInfo()
    const server = await signer.serverXOnly()
    const script = this.sharedScript(swap, server, await signer.xOnlyPublicKey())
    const [txid, voutStr] = swap.fundingOutpoint!.split(':')
    const vout = Number(voutStr)
    const unspent = async () =>
      (await getAllNormalizedVtxos(signer.indexer, [hex.encode(script.pkScript)], { spendableOnly: true })).some(
        (v) => v.txid === txid && v.vout === vout,
      )
    if (!(await unspent())) return // claimed (or swept) since the check — the next pass harvests
    const shared: SharedVtxo = { txid: txid!, vout, value: swap.fundingValue!, script }
    const ours = await signer.receiveAddress(swap.selfDelay!)
    const unroll = await signer.serverUnroll()

    let refunded = ''
    for (const outputs of freshTxidAttempts(ours, shared.value, Number(info.dust))) {
      let attempt: string
      try {
        attempt = await refundSpend(shared, outputs, unroll, signer.identity, signer.ark)
      } catch (e) {
        if (isBlocktimeLocked(e)) return // arkd's clock not past T yet — retry next pass, txid not burned
        throw e
      }
      let landed = false
      for (let i = 0; i < REGISTER_CHECKS && !landed; i++) {
        await Bun.sleep(REGISTER_INTERVAL_MS)
        landed = !(await unspent())
      }
      if (landed) {
        refunded = attempt
        break
      }
      this.d.log.warn(`receive ${swap.id}: refund ${attempt} ACKed but never registered (poisoned txid) — re-minting`)
    }
    if (!refunded) throw new Error(`receive ${swap.id}: refund never registered — retrying next pass`)

    // Record our refund before touching the invoice: if the cancel blips, the
    // row must not sit at funded where the next pass would read our own refund
    // as a spend and try to harvest it (F16).
    store.transition(swap.id, 'funded', 'refund_wait')
    this.d.emit(swap.id, 'refund_wait')
    this.d.log.info(`receive ${swap.id}: T passed unclaimed, refunded ${shared.value} sats (arkTx ${refunded})`)
    await this.cancelHeld(swap.id)
  }

  /**
   * Release the payer of a receive we already refunded on-chain, then
   * terminalize. Safe only after our own refund — cancelling a claimed swap
   * would refund the payer while the user keeps `a` (F1). A failed lookup or
   * cancel leaves refund_wait for the next pass (F16).
   */
  async resumeRefundWait(swapId: string): Promise<void> {
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) return
    try {
      await this.cancelHeld(swapId)
    } finally {
      release()
    }
  }

  private async cancelHeld(swapId: string): Promise<void> {
    const swap = this.d.store.get(swapId)
    if (!swap || swap.state !== 'refund_wait') return
    let state: string
    try {
      state = (await this.d.lnd.lookupInvoice(swap.paymentHash)).state
    } catch (e) {
      this.d.log.warn(`receive ${swapId}: invoice lookup failed, retrying next pass: ${(e as Error).message}`)
      return
    }
    if (state === 'OPEN' || state === 'ACCEPTED') {
      try {
        await this.d.lnd.cancelHoldInvoice(swap.paymentHash)
      } catch (e) {
        this.d.log.warn(`receive ${swapId}: hold-invoice cancel failed, retrying next pass: ${(e as Error).message}`)
        return
      }
    }
    this.d.store.transition(swapId, 'refund_wait', 'refunded')
    this.d.emit(swapId, 'refunded')
  }

  status(query: unknown) {
    const { swapId } = validateArgs(query, [{ name: 'swapId', type: 'string' }])
    const swap = this.d.store.get(swapId as string)
    if (!swap || swap.direction !== 'receive') throw badRequest(`unknown receive swap ${swapId}`)
    return this.statusOf(swap)
  }

  private async statusOf(swap: SwapRow) {
    const delay = swap.selfDelay!.toString()
    return {
      state: swap.state,
      fundingOutpoint: swap.fundingOutpoint ?? undefined,
      presigs: swap.presigs ? JSON.parse(swap.presigs) : undefined,
      boltzPubkey: hex.encode(await this.d.signer.xOnlyPublicKey()),
      refundLocktime: swap.refundLocktime,
      exitDelay: delay,
      // Our change output in the presigned claim uses this; equal to exitDelay
      // now that the key is ours alone.
      boltzScriptDelay: delay,
      script: swap.vhtlc ? 'vhtlc' : 'atomic4',
      ...(swap.vhtlc ? { vhtlc: swap.vhtlc } : {}),
    }
  }

  /**
   * The receiver reveals the preimage so we settle the hold invoice (the claim
   * tx carries it too; the scan harvests it if this never comes — F1).
   * Idempotent: an already-settled swap answers settled (F12).
   */
  async settle(body: unknown) {
    const args = validateArgs(body, [
      { name: 'swapId', type: 'string' },
      { name: 'preimage', type: 'string' },
    ])
    const swapId = args.swapId as string
    const preimage = String(args.preimage).toLowerCase()
    const swap = this.d.store.get(swapId)
    if (!swap || swap.direction !== 'receive') throw badRequest(`unknown receive swap ${swapId}`)
    if (swap.state === 'settled') return { settled: true }
    if (!/^[0-9a-f]{64}$/.test(preimage) || sha256Hex(preimage) !== swap.paymentHash) {
      throw badRequest('preimage does not match the invoice payment hash')
    }
    const release = this.d.locks.tryAcquire(swapId)
    if (!release) throw new HttpError(503, `swap ${swapId} is busy — retry`)
    try {
      await this.settleWith(swapId, preimage)
      return { settled: true }
    } finally {
      release()
    }
  }

  /** Shared by /receive/settle and the preimage harvester; caller holds the lock. */
  async settleWith(swapId: string, preimage: string): Promise<void> {
    const swap = this.d.store.get(swapId)!
    if (swap.state === 'settled') return
    if (swap.state !== 'funded') throw badRequest(`swap ${swapId} is ${swap.state}, not settleable`)
    try {
      await this.d.lnd.settleHoldInvoice(preimage)
    } catch (e) {
      // A settle that raced another one (or a retry after a lost reply) finds
      // the invoice already settled — that is success, not an error.
      const inv = await this.d.lnd.lookupInvoice(swap.paymentHash).catch(() => undefined)
      if (inv?.state !== 'SETTLED') throw e
    }
    this.d.store.transition(swapId, 'funded', 'settled', { preimage })
    this.d.emit(swapId, 'settled')
    this.d.log.info(`receive ${swapId}: settled the hold invoice (${swap.amount} sats)`)
  }
}
