import '../../src/polyfills'
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { ArkSigner } from '../../packages/arkswapd/ark/signer.ts'
import { BitcoindRpc } from 'arkswap-core'

// arkswap-cli as an operator runs it: `docker exec arkswapd arkswap-cli …`
// against the harness's arkswapd (its float: 2,000 × 5 + 100,000 × 3, its
// fuel: 0.01 BTC). Moves the float (an offboard and a refresh put every coin
// in a round) — run it alone or last.
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/arkswapd_cli.test.ts

const ARKD = process.env.ARKSWAPD_ARKD_URL
const BITCOIND = process.env.REGTEST_BITCOIND_URL ?? 'http://localhost:18443'

const cli = (...args: string[]) => {
  const r = spawnSync('docker', ['exec', 'arkswapd', 'arkswap-cli', ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
/** A spending command's output is two JSON documents (plan, then result) — take the last. */
const last = (out: string): any => {
  const docs = out.trim().split(/\n(?=\{)/)
  return JSON.parse(docs[docs.length - 1]!)
}
const waitFor = async <T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 180_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = await fn()
    if (v !== undefined && v !== false) return v as T
    await Bun.sleep(1000)
  }
  throw new Error(`timeout waiting for ${what}`)
}

describe.skipIf(!ARKD)('arkswap-cli inside the harness arkswapd', () => {
  const rpc = new BitcoindRpc({ url: BITCOIND, user: 'admin1', password: '123' })
  const btc = new BitcoindRpc({ url: `${BITCOIND}/wallet/default`, user: 'admin1', password: '123' })
  const mine = async (n: number) => void (await rpc.call('generatetoaddress', [n, await btc.call<string>('getnewaddress', [])]))

  test('reads: getinfo, balance, vtxos, addresses, utxos, swaps, help', async () => {
    const info = JSON.parse(cli('getinfo').out)
    expect(info.network).toBe('regtest')
    expect(info.chain.backend).toBe('bitcoind')
    expect(info.addresses.ark).toStartWith('tark1')
    expect(info.addresses.onchain).toStartWith('bcrt1p')

    const bal = JSON.parse(cli('balance').out)
    expect(bal.ark.spendable.sats).toBeGreaterThanOrEqual(100_000)
    expect(bal.onchain.confirmed.sats).toBeGreaterThan(0)
    expect(bal.lightning.localSats).toBeGreaterThan(0)
    expect(bal.ark.fundsReceivesNow.sats).toBeLessThanOrEqual(bal.ark.spendable.sats)

    const vtxos = JSON.parse(cli('ark', 'vtxos').out) as { state: string; sats: number }[]
    expect(vtxos.filter((v) => v.state === 'spendable').reduce((n, v) => n + v.sats, 0)).toBe(bal.ark.spendable.sats)

    expect(JSON.parse(cli('ark', 'address').out).address).toBe(info.addresses.ark)
    expect(JSON.parse(cli('onchain', 'address').out).address).toBe(info.addresses.onchain)
    expect((JSON.parse(cli('onchain', 'utxos').out) as unknown[]).length).toBeGreaterThan(0)
    expect(Array.isArray(JSON.parse(cli('swaps', '--limit', '5').out))).toBe(true)

    const help = cli('help')
    expect(help.code).toBe(0)
    expect(help.out).toContain('onchain sweep <btc-address>')
  }, 120_000)

  test('ark send: plan, refusal without --yes off a terminal, then the send lands', async () => {
    const to = await new ArkSigner(randomBytes(32), ARKD!).receiveAddress().then((a) => a.encode())
    const before = JSON.parse(cli('balance').out).ark.spendable.sats

    const plan = JSON.parse(cli('ark', 'send', to, '5000', '--dry-run').out)
    expect(plan).toMatchObject({ dryRun: true, to, amount: 5000, fee: 0 })
    expect(plan.change === 0 || plan.change >= 330).toBe(true)

    const refused = cli('ark', 'send', to, '5000')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('--yes')

    const sent = cli('ark', 'send', to, '5000', '--yes')
    expect(sent.code).toBe(0)
    expect(last(sent.out).txid).toMatch(/^[0-9a-f]{64}$/)
    await waitFor('the float down by 5000', () => (JSON.parse(cli('balance').out).ark.spendable.sats === before - 5000 ? true : undefined))

    expect(cli('ark', 'send', 'bcrt1qnotark', '5000', '--dry-run').err).toContain('not an Ark address')
  }, 180_000)

  test('ark sweep and onchain sweep: plans that leave nothing', async () => {
    const to = await new ArkSigner(randomBytes(32), ARKD!).receiveAddress().then((a) => a.encode())
    const bal = JSON.parse(cli('balance').out)
    const arkPlan = JSON.parse(cli('ark', 'sweep', to, '--dry-run').out)
    expect(arkPlan.amount).toBe(bal.ark.spendable.sats)

    const dest = await btc.call<string>('getnewaddress', [])
    const chainPlan = JSON.parse(cli('onchain', 'sweep', dest, '--fee-rate', '3', '--dry-run').out)
    expect(chainPlan.amount + chainPlan.fee).toBe(bal.onchain.confirmed.sats)
    expect(chainPlan.fee).toBe(Math.ceil(chainPlan.vsize * 3))
    expect(chainPlan.change).toBe(0)
    expect(chainPlan.warnings.join(' ')).toContain('nothing')
  }, 60_000)

  test('onchain send: exact fee, change home, the coins arrive', async () => {
    const dest = await btc.call<string>('getnewaddress', [])
    const r = cli('onchain', 'send', dest, '10000', '--fee-rate', '2', '--yes')
    expect(r.code).toBe(0)
    const sent = last(r.out)
    expect(sent.amount).toBe(10_000)
    expect(sent.fee).toBe(Math.ceil(sent.vsize * 2))
    await mine(1)
    const tx = await rpc.call<{ vout: { value: number; scriptPubKey: { address?: string } }[]; confirmations?: number }>('getrawtransaction', [sent.txid, true])
    expect(tx.confirmations).toBeGreaterThan(0)
    expect(tx.vout.find((o) => o.scriptPubKey.address === dest)?.value).toBe(0.0001)
  }, 120_000)

  test('ark offboard: float → a bitcoin address in a round, arkd’s fee off the top', async () => {
    const dest = await btc.call<string>('getnewaddress', [])
    const plan = JSON.parse(cli('ark', 'offboard', dest, '20000', '--dry-run').out)
    expect(plan).toMatchObject({ dryRun: true, amount: 20_000 })
    expect(plan.roundTotal).toBe(plan.amount + plan.arkdFee + plan.change)
    const r = cli('ark', 'offboard', dest, '20000', '--yes')
    expect(r.code).toBe(0)
    const done = last(r.out)
    expect(done.txid).toMatch(/^[0-9a-f]{64}$/)
    await mine(1)
    await waitFor('the offboarded coins on chain', async () => {
      const got = await btc.call<number>('getreceivedbyaddress', [dest, 0])
      return got >= 0.0002 ? true : undefined
    })
  }, 300_000)

  test('ark refresh --all: every coin into a fresh batch', async () => {
    const before = JSON.parse(cli('balance').out).ark.spendable.sats
    const r = cli('ark', 'refresh', '--all')
    expect(r.code).toBe(0)
    const out = JSON.parse(r.out)
    expect(out.round).toMatch(/^[0-9a-f]{64}$/)
    expect(out.sats).toBeGreaterThan(0)
    await waitFor('the float back after the round', () => (JSON.parse(cli('balance').out).ark.spendable.sats >= before - 1000 ? true : undefined))
  }, 300_000)

  test('ark refresh --all --split 8: the float reshaped into 8 even coins (an offboard left one)', async () => {
    const r = cli('ark', 'refresh', '--all', '--split', '8')
    expect(r.code).toBe(0)
    const coins = await waitFor('8 coins', () => {
      const v = (JSON.parse(cli('ark', 'vtxos').out) as { state: string; sats: number }[]).filter((c) => c.state === 'spendable')
      return v.length === 8 ? v : undefined
    })
    expect(new Set(coins.map((c) => c.sats)).size).toBeLessThanOrEqual(2) // even, the remainder on one
    expect(cli('ark', 'refresh', '--all', '--split', '1').code).toBe(2)
  }, 300_000)
})
