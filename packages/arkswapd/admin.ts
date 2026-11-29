import { randomBytes, timingSafeEqual } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import {
  Estimator,
  Ramps,
  TxWeightEstimator,
  canRecoverOnchain,
  canSpendOffchain,
  getNetwork,
  type OnchainProvider,
  type VirtualCoin,
} from '@arkade-os/sdk'
import { isEligibleFundingInput, policyFor, receiveFundingMarginSecs, receiveTimeouts, selectSpendInputs } from 'arkswap-core'
import type { ArkSigner } from './ark/signer.ts'
import type { ArkswapdConfig } from './config.ts'
import type { FloatLock, FloatManager, FloatRenewer } from './float.ts'
import { buildFuelSpend, planFuelSpend, type FuelCoin } from './fuel_spend.ts'
import type { LndClient } from './lnd/client.ts'
import type { Logger } from './log.ts'
import type { OnchainExecutor } from './onchain.ts'
import type { SwapRow, SwapStore } from './store.ts'

// The operator's side door (arkswap-cli): what arkswapd holds and moving it.
// Everything runs inside the daemon, not beside it: the float's coins are
// also what receives are funded from, so a send picks them under the same
// FloatLock the funding and the renewal take — a CLI that opened the key
// itself could spend a coin a receive was about to use.
//
// The API listens on 127.0.0.1 inside the container only (other containers on
// ark-net can't reach it; the CLI runs via `docker exec`) and wants the cookie
// arkswapd writes at boot next to its database, like bitcoind's .cookie.

const TERMINAL: Record<string, readonly string[]> = {
  send: ['claimed', 'cancelled'],
  receive: ['settled', 'refunded', 'failed'],
}

export interface AdminDeps {
  config: ArkswapdConfig
  signer: ArkSigner
  store: SwapStore
  lnd: LndClient
  floatLock: FloatLock
  floatManager: FloatManager
  renewer: FloatRenewer
  /** Absent without config.chain: the onchain commands then refuse. */
  chain?: { provider: OnchainProvider; executor: OnchainExecutor }
  startedAt: number
  log: Logger
}

const sum = (cs: readonly { value: number }[]) => cs.reduce((n, c) => n + c.value, 0)
const outpoint = (c: { txid: string; vout: number }) => `${c.txid}:${c.vout}`
const nowSecs = () => Math.floor(Date.now() / 1000)
const expirySecs = (v: VirtualCoin) => (v.expiresAt ? Math.floor(v.expiresAt.getTime() / 1000) : null)

function wholeSats(v: unknown, what: string, min: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new Error(`${what} must be a whole number of sats ≥ ${min}, got ${String(v)}`)
  return v
}

export class AdminService {
  constructor(private readonly d: AdminDeps) {}

  // ---- reads -------------------------------------------------------------

  async getinfo() {
    const { config, signer, lnd, store, chain } = this.d
    const [ark, ln, tip, arkAddress, fuel] = await Promise.all([
      signer.getInfo().then(
        (i) => ({ url: config.arkdUrl, network: i.network, signerPubkey: i.signerPubkey, exitDelaySecs: Number(i.unilateralExitDelay), dust: Number(i.dust) }),
        (e) => ({ url: config.arkdUrl, error: (e as Error).message }),
      ),
      lnd.getInfo().then(
        (i) => ({ socket: config.lnd.socket, pubkey: i.pubkey, version: i.version, blockHeight: i.blockHeight, syncedToChain: i.syncedToChain }),
        (e) => ({ socket: config.lnd.socket, error: (e as Error).message }),
      ),
      chain ? chain.provider.getChainTip().then((t) => t.height, () => null) : null,
      signer.receiveAddress().then((a) => a.encode(), () => null),
      chain ? chain.executor.fuel().then((w) => w.address, () => null) : null,
    ])
    const swaps: Record<string, Record<string, number>> = { send: {}, receive: {} }
    for (const c of store.counts()) swaps[c.direction]![c.state] = c.n
    return {
      network: config.network,
      uptimeSecs: nowSecs() - this.d.startedAt,
      arkd: ark,
      lnd: ln,
      chain: config.chain ? { backend: config.chain.kind, url: config.chain.url, tipHeight: tip } : null,
      addresses: { ark: arkAddress, onchain: fuel },
      knobs: config.swap,
      swaps,
    }
  }

  async balance() {
    const { signer, lnd, store, chain, config } = this.d
    const at = { timestamp: new Date() }
    const [live, recoverable, unrolled, info] = await Promise.all([
      signer.ownVtxos(),
      signer.ownRecoverableVtxos().catch(() => [] as VirtualCoin[]),
      signer.ownUnrolledVtxos().catch(() => [] as VirtualCoin[]),
      signer.getInfo(),
    ])
    const spendable = live.filter((v) => canSpendOffchain(v, at))
    const stale = [...recoverable, ...live.filter((v) => canRecoverOnchain(v, at))]
    const seen = new Set<string>()
    const recov = stale.filter((v) => !seen.has(outpoint(v)) && seen.add(outpoint(v)))
    // What a dust+ receive opened now could be funded from (its VHTLC funding rules).
    const p = policyFor(Number(info.unilateralExitDelay), info.network)
    const T = receiveTimeouts(p, nowSecs(), config.swap.receiveWindowSecs).refundLocktime
    const args = { dust: Number(info.dust), refundLocktime: BigInt(T), marginSecs: receiveFundingMarginSecs(p) }
    const fundable = spendable.filter((v) => isEligibleFundingInput(v, args).eligible)
    const fuelCoins = chain ? await this.fuelCoins().catch(() => null) : null
    const ln = await lnd.channelBalance().catch((e) => ({ error: (e as Error).message }))
    const active = (dir: 'send' | 'receive') => store.recent({ direction: dir, limit: 10_000 }).filter((r) => !TERMINAL[dir]!.includes(r.state))
    const inSwaps = (rows: SwapRow[]) => ({ count: rows.length, sats: rows.reduce((n, r) => n + r.amount, 0) })
    return {
      ark: {
        spendable: { sats: sum(spendable), coins: spendable.length },
        recoverable: { sats: sum(recov), coins: recov.length, note: recov.length ? 'past its batch — `ark refresh` brings it back' : undefined },
        unrolled: { sats: sum(unrolled), coins: unrolled.length, note: unrolled.length ? 'on chain, swept to the fuel address after the exit delay' : undefined },
        fundsReceivesNow: { sats: sum(fundable), coins: fundable.length, note: 'coins a dust+ receive opened now may use (batch outlives its T)' },
      },
      onchain: fuelCoins ? { confirmed: { sats: sum(fuelCoins), coins: fuelCoins.length } } : null,
      lightning: ln,
      inSwaps: { receive: inSwaps(active('receive')), send: inSwaps(active('send')) },
    }
  }

  async vtxos(params: { all?: boolean }) {
    const { signer } = this.d
    const at = { timestamp: new Date() }
    const now = nowSecs()
    const [live, recoverable, unrolled] = await Promise.all([
      signer.ownVtxos(),
      signer.ownRecoverableVtxos().catch(() => [] as VirtualCoin[]),
      params.all ? signer.ownUnrolledVtxos() : Promise.resolve([] as VirtualCoin[]),
    ])
    const byKey = new Map<string, VirtualCoin>()
    for (const v of [...live, ...recoverable, ...unrolled]) byKey.set(outpoint(v), v)
    return [...byKey.values()]
      .map((v) => {
        const exp = expirySecs(v)
        return {
          outpoint: outpoint(v),
          sats: v.value,
          state: v.isUnrolled ? 'unrolled' : canSpendOffchain(v, at) ? 'spendable' : canRecoverOnchain(v, at) ? 'recoverable' : 'spent',
          preconfirmed: Boolean(v.isPreconfirmed),
          expiresAt: exp ? new Date(exp * 1000).toISOString() : null,
          expiresInHours: exp ? Math.round(((exp - now) / 3600) * 10) / 10 : null,
        }
      })
      .sort((a, b) => (a.expiresAt ?? '').localeCompare(b.expiresAt ?? ''))
  }

  swaps(params: { direction?: string; state?: string; limit?: number }) {
    if (params.direction !== undefined && params.direction !== 'send' && params.direction !== 'receive') throw new Error('direction is send or receive')
    const rows = this.d.store.recent({ direction: params.direction as 'send' | 'receive' | undefined, state: params.state, limit: params.limit ?? 20 })
    return rows.map((r) => ({
      id: r.id,
      direction: r.direction,
      state: r.state,
      sats: r.amount,
      feeSats: r.feeSats,
      script: r.vhtlc ? 'vhtlc' : '4leaf',
      onchain: r.onchain?.stage ?? null,
      createdAt: new Date(r.createdAt * 1000).toISOString(),
      refundLocktime: new Date(r.refundLocktime * 1000).toISOString(),
    }))
  }

  swap(params: { id?: string }) {
    if (!params.id) throw new Error('swap id required')
    const r = this.d.store.get(params.id) ?? this.d.store.getByPaymentHash(params.id)
    if (!r) throw new Error(`no swap ${params.id} (id or payment hash)`)
    return r
  }

  async arkAddress() {
    return { address: (await this.d.signer.receiveAddress()).encode() }
  }

  async onchainAddress() {
    return { address: (await this.requireChain().executor.fuel()).address }
  }

  async onchainUtxos() {
    const fuel = await this.requireChain().executor.fuel()
    const coins = await this.requireChain().provider.getCoins(fuel.address)
    return coins.map((c) => ({ outpoint: outpoint(c), sats: c.value, confirmed: c.status.confirmed, height: c.status.block_height ?? null }))
  }

  async onchainFeerate() {
    const est = await this.requireChain().provider.getFeeRate()
    return { satPerVbyte: est ?? null, note: est === undefined ? 'the backend has no estimate (fresh node or regtest) — pass --fee-rate' : undefined }
  }

  // ---- ark (the float) ---------------------------------------------------

  /** An offchain send to an Ark address: our coin selection (no sub-dust change), the SDK's signing. */
  async arkSend(params: { address?: string; amount?: number; dryRun?: boolean }) {
    const address = await this.arkDestination(params.address)
    const dust = Number((await this.d.signer.getInfo()).dust)
    const amount = wholeSats(params.amount, 'amount', dust)
    return this.d.floatLock.run(async () => {
      const coins = (await this.d.signer.ownVtxos()).filter((v) => canSpendOffchain(v, { timestamp: new Date() }))
      const picked = selectSpendInputs(coins, { target: amount, changeDust: dust, exitCostOf: () => 0 })
      if (picked.length === 0) {
        throw new Error(`the float's ${coins.length} spendable coin(s) (${sum(coins)} sats) can't send ${amount} without a sub-dust change — send exactly a coin total, or less`)
      }
      const plan = { to: address, amount, inputs: picked.map(outpoint), inputTotal: sum(picked), change: sum(picked) - amount, fee: 0 }
      if (params.dryRun) return { dryRun: true, ...plan }
      const txid = await this.sendOffchain(address, amount, picked)
      this.d.log.info(`admin: ark send ${amount} sats → ${address} (${txid})`)
      return { txid, ...plan }
    })
  }

  /** Every spendable coin to one Ark address, no change. */
  async arkSweep(params: { address?: string; dryRun?: boolean }) {
    const address = await this.arkDestination(params.address)
    const dust = Number((await this.d.signer.getInfo()).dust)
    return this.d.floatLock.run(async () => {
      const coins = (await this.d.signer.ownVtxos()).filter((v) => canSpendOffchain(v, { timestamp: new Date() }))
      const amount = sum(coins)
      if (amount < dust) throw new Error(`the float's spendable coins total ${amount} sats — below dust (${dust})`)
      const plan = {
        to: address,
        amount,
        inputs: coins.map(outpoint),
        fee: 0,
        warning: 'the float is emptied: receives answer 503 until it is topped up again',
      }
      if (params.dryRun) return { dryRun: true, ...plan }
      const txid = await this.sendOffchain(address, amount, coins)
      this.d.log.info(`admin: ark sweep ${amount} sats → ${address} (${txid})`)
      return { txid, ...plan }
    })
  }

  /**
   * A collaborative exit to a bitcoin address, in a round. Ramps.offboard puts
   * every coin in (spendable and recoverable) and returns the change as one
   * coin; arkd's onchain-output intent fee comes out of the round.
   */
  async arkOffboard(params: { address?: string; amount?: number | 'all'; dryRun?: boolean }) {
    const { signer, config } = this.d
    const address = params.address ?? ''
    try {
      TxWeightEstimator.create().addOutputAddress(address, getNetwork(config.network))
    } catch {
      throw new Error(`not a ${config.network} bitcoin address: ${address || '(missing)'}`)
    }
    const info = await signer.getInfo()
    const dust = Number(info.dust)
    const fee = (sats: number) => Number(new Estimator(info.fees.intentFee).evalOnchainOutput({ amount: BigInt(sats), script: '' }).satoshis)
    return this.d.floatLock.run(async () => {
      const at = { timestamp: new Date() }
      const [live, recoverable] = await Promise.all([signer.ownVtxos(), signer.ownRecoverableVtxos().catch(() => [] as VirtualCoin[])])
      const coins = [...live.filter((v) => canSpendOffchain(v, at) || canRecoverOnchain(v, at)), ...recoverable]
      const roundTotal = sum([...new Map(coins.map((c) => [outpoint(c), c])).values()])
      const all = params.amount === 'all'
      const amount = all ? roundTotal - fee(roundTotal) : wholeSats(params.amount, 'amount', dust)
      const change = roundTotal - amount - fee(amount)
      if (amount < dust) throw new Error(`the float (${roundTotal} sats) can't offboard: after arkd's fee (${fee(roundTotal)}) the output is below dust`)
      if (change < 0) throw new Error(`the float holds ${roundTotal} sats — not enough for ${amount} plus arkd's fee (${fee(amount)})`)
      if (change > 0 && change < dust) {
        throw new Error(`${amount} would leave a ${change}-sat change — below dust; offboard at most ${roundTotal - dust - fee(amount)} or use all`)
      }
      const plan = {
        to: address,
        amount,
        arkdFee: all ? fee(roundTotal) : fee(amount),
        roundTotal,
        change,
        note: 'every coin joins the round; the change comes back as one coin — reshape it with `ark refresh --all --split <n>`',
      }
      if (params.dryRun) return { dryRun: true, ...plan }
      const wallet = await this.wallet()
      const txid = await new Ramps(wallet).offboard(address, info.fees, all ? undefined : BigInt(amount))
      this.d.log.info(`admin: offboard ${amount} sats → ${address} (${txid})`)
      return { txid, ...plan }
    })
  }

  /** Renew now: the coins due (as the automatic renewal would), or every coin. */
  async arkRefresh(params: { all?: boolean; split?: number }) {
    if (params.split !== undefined && (!Number.isInteger(params.split) || params.split < 2 || params.split > 64)) {
      throw new Error('--split is a whole number of coins from 2 to 64')
    }
    return this.d.renewer.renewNow(Boolean(params.all), params.split)
  }

  // ---- onchain (the fuel wallet) -----------------------------------------

  async onchainSend(params: { address?: string; amount?: number; feeRate?: number; dryRun?: boolean; force?: boolean }) {
    return this.fuelSpend(params.address, wholeSats(params.amount, 'amount', 1), params)
  }

  async onchainSweep(params: { address?: string; feeRate?: number; dryRun?: boolean; force?: boolean }) {
    return this.fuelSpend(params.address, 'all', params)
  }

  // ---- internals ---------------------------------------------------------

  private requireChain() {
    if (!this.d.chain) throw new Error('no chain backend configured (config.chain) — the fuel wallet has nothing to read or broadcast through')
    return this.d.chain
  }

  private async wallet() {
    if (!this.d.floatManager.wallet) throw new Error('the float wallet is unavailable')
    return this.d.floatManager.wallet()
  }

  private async arkDestination(address: string | undefined): Promise<string> {
    const own = (await this.d.signer.receiveAddress()).encode()
    const hrp = own.slice(0, own.lastIndexOf('1'))
    if (!address || !address.startsWith(hrp + '1')) throw new Error(`not an Ark address for this network (${hrp}1…): ${address || '(missing)'}`)
    if (address === own) throw new Error('that is arkswapd’s own float address')
    return address
  }

  /** The SDK wallet spends exactly the coins we picked (its view of them, with their tapscripts). */
  private async sendOffchain(address: string, amount: number, picked: readonly VirtualCoin[]): Promise<string> {
    const wallet = await this.wallet()
    const want = new Set(picked.map(outpoint))
    const mine = (await wallet.getVtxos()).filter((v) => want.has(outpoint(v)))
    if (mine.length !== want.size) throw new Error('the SDK wallet hasn’t synced every picked coin yet — try again in a moment')
    return wallet.send({ recipients: [{ address, amount }], selectedVtxos: mine })
  }

  private async fuelCoins(): Promise<FuelCoin[]> {
    const { provider, executor } = this.requireChain()
    const fuel = await executor.fuel()
    return (await provider.getCoins(fuel.address)).filter((c) => c.status.confirmed).map((c) => ({ txid: c.txid, vout: c.vout, value: c.value }))
  }

  private async fuelSpend(address: string | undefined, amount: number | 'all', params: { feeRate?: number; dryRun?: boolean; force?: boolean }) {
    const { provider, executor } = this.requireChain()
    const { config, signer, store } = this.d
    if (!address) throw new Error('destination bitcoin address required')
    const fuel = await executor.fuel()
    if (address === fuel.address) throw new Error('that is the fuel address itself')
    const est = await provider.getFeeRate().catch(() => undefined)
    const feeRate = params.feeRate ?? Math.max(1, Math.ceil(est ?? 1))
    const plan = planFuelSpend({ coins: await this.fuelCoins(), destination: address, fuelAddress: fuel.address, amount, feeRate, network: config.network })
    // The fuel pays the CPFPs of an unroll the executor is pushing: emptying it
    // mid-unroll can miss a deadline (security ledger F36).
    const onchainActive = [...store.list('send', ['ln_inflight']), ...store.list('receive', ['funded', 'refund_wait'])].filter(
      (r) => r.onchain && r.onchain.stage !== 'done' && r.onchain.stage !== 'abandoned',
    ).length
    const warnings = [
      ...(amount === 'all' || plan.change === 0 ? ['the fuel is left with nothing: an unroll arkswapd must push can’t pay its CPFP until it is funded again'] : []),
      ...(onchainActive ? [`${onchainActive} swap(s) are being enforced on chain right now and draw on this fuel`] : []),
    ]
    const out = { to: address, ...plan, inputs: plan.inputs.map(outpoint), warnings }
    if (params.dryRun) return { dryRun: true, ...out }
    if (onchainActive && !params.force) throw new Error(`${onchainActive} swap(s) are being enforced on chain with this fuel — pass --force to spend it anyway`)
    const tx = buildFuelSpend(plan, { destination: address, fuelAddress: fuel.address, fuelP2TR: fuel.onchainP2TR, network: config.network })
    const signed = await signer.identity.sign(tx)
    signed.finalize()
    const txid = await provider.broadcastTransaction(signed.hex)
    this.d.log.info(`admin: onchain ${amount === 'all' ? 'sweep' : 'send'} ${plan.amount} sats → ${address} at ${feeRate} sat/vB (${txid})`)
    return { txid, ...out }
  }
}

/** The RPC surface: method name → handler. The CLI's commands map onto these. */
export function adminMethods(svc: AdminService): Record<string, (params: any) => Promise<unknown> | unknown> {
  return {
    getinfo: () => svc.getinfo(),
    balance: () => svc.balance(),
    vtxos: (p) => svc.vtxos(p),
    swaps: (p) => svc.swaps(p),
    swap: (p) => svc.swap(p),
    'ark.address': () => svc.arkAddress(),
    'ark.send': (p) => svc.arkSend(p),
    'ark.sweep': (p) => svc.arkSweep(p),
    'ark.offboard': (p) => svc.arkOffboard(p),
    'ark.refresh': (p) => svc.arkRefresh(p),
    'onchain.address': () => svc.onchainAddress(),
    'onchain.utxos': () => svc.onchainUtxos(),
    'onchain.feerate': () => svc.onchainFeerate(),
    'onchain.send': (p) => svc.onchainSend(p),
    'onchain.sweep': (p) => svc.onchainSweep(p),
  }
}

/** JSON with bigints as strings (swap rows carry one). */
export const toJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)

/**
 * The admin listener: POST /rpc {method, params}, on 127.0.0.1 only, with the
 * cookie (32 random bytes, hex) as a bearer token. The cookie is written at
 * start (mode 600, beside the database) and removed at stop.
 */
export function startAdmin(svc: AdminService, a: { port: number; cookiePath: string; log: Logger }): { port: number; stop(): void } {
  const cookie = randomBytes(32).toString('hex')
  writeFileSync(a.cookiePath, cookie, { mode: 0o600 })
  const methods = adminMethods(svc)
  const want = Buffer.from(`Bearer ${cookie}`)
  const reply = (status: number, body: unknown) => new Response(toJson(body), { status, headers: { 'content-type': 'application/json' } })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: a.port,
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/rpc') return reply(404, { error: 'POST /rpc' })
      const got = Buffer.from(req.headers.get('authorization') ?? '')
      if (got.length !== want.length || !timingSafeEqual(got, want)) return reply(401, { error: 'bad or missing cookie' })
      let call: { method?: unknown; params?: unknown }
      try {
        call = (await req.json()) as typeof call
      } catch {
        return reply(400, { error: 'body must be JSON {method, params}' })
      }
      const fn = typeof call.method === 'string' ? methods[call.method] : undefined
      if (!fn) return reply(400, { error: `unknown method ${String(call.method)}` })
      try {
        return reply(200, { result: await fn(call.params ?? {}) })
      } catch (e) {
        return reply(400, { error: (e as Error).message })
      }
    },
  })
  a.log.info(`admin: listening on 127.0.0.1:${server.port} (arkswap-cli inside this container; cookie ${a.cookiePath})`)
  return {
    port: server.port ?? a.port,
    stop() {
      server.stop(true)
      rmSync(a.cookiePath, { force: true })
    },
  }
}
