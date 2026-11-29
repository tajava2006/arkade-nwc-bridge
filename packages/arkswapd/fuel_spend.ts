import { Transaction, TxWeightEstimator, getNetwork, type NetworkName } from '@arkade-os/sdk'

// The fuel wallet's own spends, for the operator CLI (arkswap-cli onchain
// send / sweep). Exact fees: the size is the final transaction's — N key-path
// P2TR inputs of the fuel key, the destination, and change when there is one
// — so a sweep leaves nothing behind and a send pays exactly rate × vsize.
// Inputs signal RBF, so a send stuck at too low a rate can be replaced.

/** The SDK's onchain dust (any output type relays above it). */
export const ONCHAIN_DUST_SATS = 546
const RBF_SEQUENCE = 0xfffffffd

export interface FuelCoin {
  txid: string
  vout: number
  value: number
}

export interface FuelSpendPlan {
  inputs: FuelCoin[]
  /** What the destination receives. */
  amount: number
  fee: number
  /** Back to the fuel address; 0 when none (a change under dust joins the fee). */
  change: number
  vsize: number
  feeRate: number
  /** Sum of the inputs. */
  inputTotal: number
}

const vsizeOf = (inputs: number, outputs: readonly string[], network: NetworkName): number => {
  const est = TxWeightEstimator.create()
  for (let i = 0; i < inputs; i++) est.addKeySpendInput()
  for (const address of outputs) est.addOutputAddress(address, getNetwork(network))
  return Number(est.vsize().value)
}

const feeAt = (vsize: number, feeRate: number): number => Math.ceil(vsize * feeRate)

/**
 * Plan a spend of the fuel coins to `destination`. `amount: 'all'` is a sweep:
 * every coin, one output, the value minus the fee. A fixed amount takes the
 * largest coins first until it and the fee are covered, sending change back to
 * `fuelAddress` when that change is at least dust and folding it into the fee
 * otherwise. Throws when the coins can't cover it or the output would be dust.
 */
export function planFuelSpend(a: {
  coins: readonly FuelCoin[]
  destination: string
  fuelAddress: string
  amount: number | 'all'
  feeRate: number
  network: NetworkName
}): FuelSpendPlan {
  if (!(a.feeRate > 0)) throw new Error(`fee rate must be positive (sat/vB), got ${a.feeRate}`)
  const total = (cs: readonly FuelCoin[]) => cs.reduce((n, c) => n + c.value, 0)
  if (a.coins.length === 0) throw new Error('the fuel address holds no confirmed coin')
  if (a.amount === 'all') {
    const vsize = vsizeOf(a.coins.length, [a.destination], a.network)
    const fee = feeAt(vsize, a.feeRate)
    const amount = total(a.coins) - fee
    if (amount < ONCHAIN_DUST_SATS) {
      throw new Error(`a sweep of ${total(a.coins)} sats at ${a.feeRate} sat/vB pays ${fee} in fees and leaves ${amount} — below dust (${ONCHAIN_DUST_SATS})`)
    }
    return { inputs: [...a.coins], amount, fee, change: 0, vsize, feeRate: a.feeRate, inputTotal: total(a.coins) }
  }
  if (!Number.isInteger(a.amount) || a.amount < ONCHAIN_DUST_SATS) {
    throw new Error(`amount must be a whole number of sats ≥ ${ONCHAIN_DUST_SATS} (dust), got ${a.amount}`)
  }
  const sorted = [...a.coins].sort((x, y) => y.value - x.value)
  for (let k = 1; k <= sorted.length; k++) {
    const inputs = sorted.slice(0, k)
    const have = total(inputs)
    const withChange = vsizeOf(k, [a.destination, a.fuelAddress], a.network)
    const change = have - a.amount - feeAt(withChange, a.feeRate)
    if (change >= ONCHAIN_DUST_SATS) {
      return { inputs, amount: a.amount, fee: feeAt(withChange, a.feeRate), change, vsize: withChange, feeRate: a.feeRate, inputTotal: have }
    }
    const noChange = vsizeOf(k, [a.destination], a.network)
    if (have - a.amount >= feeAt(noChange, a.feeRate)) {
      // the leftover is under dust: it goes to the miners instead of a change output
      return { inputs, amount: a.amount, fee: have - a.amount, change: 0, vsize: noChange, feeRate: a.feeRate, inputTotal: have }
    }
  }
  throw new Error(`the fuel holds ${total(a.coins)} sats — not enough for ${a.amount} plus the fee at ${a.feeRate} sat/vB`)
}

/** The unsigned transaction for a plan: fuel key-path inputs (RBF), destination, change. */
export function buildFuelSpend(
  plan: FuelSpendPlan,
  a: { destination: string; fuelAddress: string; fuelP2TR: { script: Uint8Array; tapInternalKey: Uint8Array }; network: NetworkName },
): Transaction {
  const network = getNetwork(a.network)
  const tx = new Transaction({ version: 2 })
  for (const c of plan.inputs) {
    tx.addInput({
      txid: c.txid,
      index: c.vout,
      witnessUtxo: { script: a.fuelP2TR.script, amount: BigInt(c.value) },
      tapInternalKey: a.fuelP2TR.tapInternalKey,
      sequence: RBF_SEQUENCE,
    })
  }
  tx.addOutputAddress(a.destination, BigInt(plan.amount), network)
  if (plan.change > 0) tx.addOutputAddress(a.fuelAddress, BigInt(plan.change), network)
  return tx
}
