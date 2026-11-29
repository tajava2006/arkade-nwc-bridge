import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { schnorr } from '@noble/curves/secp256k1.js'
import { p2tr } from '@scure/btc-signer'
import { getNetwork } from '@arkade-os/sdk'
import { ONCHAIN_DUST_SATS, buildFuelSpend, planFuelSpend, type FuelCoin } from '../../packages/arkswapd/fuel_spend.ts'

// arkswap-cli onchain send / sweep: the fee is rate × the final tx's vsize,
// a sweep leaves nothing, a send's change goes home or — under dust — to the fee.

const key = () => p2tr(schnorr.getPublicKey(randomBytes(32)), undefined, getNetwork('regtest'))
const fuel = key()
const dest = key().address!
const coin = (value: number, i = 0): FuelCoin => ({ txid: String(i).padStart(64, 'a'), vout: i, value })
const base = { destination: dest, fuelAddress: fuel.address!, network: 'regtest' as const }

describe('planFuelSpend', () => {
  test('sweep: every coin in, one output = total − rate × vsize', () => {
    const plan = planFuelSpend({ ...base, coins: [coin(50_000, 1), coin(20_000, 2)], amount: 'all', feeRate: 3 })
    expect(plan.inputs).toHaveLength(2)
    expect(plan.change).toBe(0)
    expect(plan.fee).toBe(Math.ceil(plan.vsize * 3))
    expect(plan.amount + plan.fee).toBe(70_000)
    // 2 key-path inputs (57.5 vB each) + 1 P2TR output (43) + overhead (10.5) ≈ 169 vB
    expect(plan.vsize).toBeGreaterThan(140)
    expect(plan.vsize).toBeLessThanOrEqual(172)
  })

  test('send: largest coin first, change back to the fuel', () => {
    const plan = planFuelSpend({ ...base, coins: [coin(5_000, 1), coin(80_000, 2), coin(20_000, 3)], amount: 30_000, feeRate: 2 })
    expect(plan.inputs.map((c) => c.value)).toEqual([80_000])
    expect(plan.amount).toBe(30_000)
    expect(plan.amount + plan.fee + plan.change).toBe(80_000)
    expect(plan.change).toBeGreaterThanOrEqual(ONCHAIN_DUST_SATS)
  })

  test('send: a change under dust joins the fee — no change output', () => {
    const plan = planFuelSpend({ ...base, coins: [coin(10_500, 1)], amount: 10_000, feeRate: 1 })
    expect(plan.change).toBe(0)
    expect(plan.fee).toBe(500)
    expect(plan.vsize).toBeLessThan(120) // one output
  })

  test('send: takes more coins until amount + fee is covered', () => {
    const plan = planFuelSpend({ ...base, coins: [coin(6_000, 1), coin(6_000, 2), coin(6_000, 3)], amount: 15_000, feeRate: 2 })
    expect(plan.inputs).toHaveLength(3)
  })

  test('refusals: too little, dust output, bad rate, no coins', () => {
    expect(() => planFuelSpend({ ...base, coins: [coin(1_000)], amount: 5_000, feeRate: 1 })).toThrow('not enough')
    expect(() => planFuelSpend({ ...base, coins: [coin(700)], amount: 'all', feeRate: 5 })).toThrow('below dust')
    expect(() => planFuelSpend({ ...base, coins: [coin(9_000)], amount: 100, feeRate: 1 })).toThrow('≥ 546')
    expect(() => planFuelSpend({ ...base, coins: [coin(9_000)], amount: 'all', feeRate: 0 })).toThrow('positive')
    expect(() => planFuelSpend({ ...base, coins: [], amount: 'all', feeRate: 1 })).toThrow('no confirmed coin')
  })

  test('a wrong-network address is refused', () => {
    const mainnet = p2tr(schnorr.getPublicKey(randomBytes(32)), undefined, getNetwork('bitcoin')).address!
    expect(() => planFuelSpend({ ...base, destination: mainnet, coins: [coin(9_000)], amount: 'all', feeRate: 1 })).toThrow()
  })
})

describe('buildFuelSpend', () => {
  test('outputs = plan: destination, then change; inputs signal RBF', () => {
    const plan = planFuelSpend({ ...base, coins: [coin(80_000, 2)], amount: 30_000, feeRate: 2 })
    const tx = buildFuelSpend(plan, { ...base, fuelP2TR: { script: fuel.script, tapInternalKey: fuel.tapInternalKey! } })
    expect(tx.outputsLength).toBe(2)
    expect(Number(tx.getOutput(0).amount)).toBe(30_000)
    expect(Number(tx.getOutput(1).amount)).toBe(plan.change)
    expect(tx.getInput(0).sequence).toBe(0xfffffffd)
  })
})
