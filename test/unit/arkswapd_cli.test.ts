import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startAdmin, type AdminService } from '../../packages/arkswapd/admin.ts'
import { main } from '../../packages/arkswapd/cli.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'

// arkswap-cli against a real admin listener with a stub service: the cookie
// gate, the plan → ask → send flow of the spending commands, usage errors.

const calls: { method: string; params: any }[] = []
const record = (method: string, result: unknown = { ok: true }) => async (params: any) => {
  calls.push({ method, params })
  if (params?.address === 'bad') throw new Error('not an Ark address')
  return result
}
const stub = {
  getinfo: record('getinfo', { network: 'regtest' }),
  arkSend: record('ark.send', { plan: true }),
  onchainSweep: record('onchain.sweep'),
} as unknown as AdminService

const dir = mkdtempSync(join(tmpdir(), 'arkswap-cli-'))
const cookiePath = join(dir, 'arkswapd.cookie')
let admin: { port: number; stop(): void }
let cfg: string

beforeAll(() => {
  admin = startAdmin(stub, { port: 0, cookiePath, log: createLogger('error') })
  cfg = join(dir, 'arkswapd.json')
  writeFileSync(cfg, JSON.stringify({ dbPath: join(dir, 'db.sqlite'), admin: { port: admin.port } }))
})
afterAll(() => admin.stop())

const run = (...argv: string[]) => main(['--config', cfg, ...argv])

describe('arkswap-cli', () => {
  test('help and usage errors exit without calling the daemon', async () => {
    calls.length = 0
    expect(await main(['help'])).toBe(0)
    expect(await main(['help', 'ark', 'send'])).toBe(0)
    expect(await main(['nope'])).toBe(2)
    expect(await main(['ark', 'send', 'tark1x'])).toBe(2) // no amount
    expect(await main(['ark', 'send', 'tark1x', '1.5'])).toBe(2)
    expect(await main(['onchain', 'send', 'bcrt1x', '1000', '--fee-rate', 'zero'])).toBe(2)
    expect(calls).toEqual([])
  })

  test('a read is one call', async () => {
    calls.length = 0
    expect(await run('getinfo')).toBe(0)
    expect(calls.map((c) => c.method)).toEqual(['getinfo'])
  })

  test('--dry-run: the plan only', async () => {
    calls.length = 0
    expect(await run('ark', 'send', 'tark1x', '10_000', '--dry-run')).toBe(0)
    expect(calls).toEqual([{ method: 'ark.send', params: { address: 'tark1x', amount: 10_000, dryRun: true } }])
  })

  test('no terminal, no --yes: the plan is shown and nothing is sent', async () => {
    calls.length = 0
    expect(await run('ark', 'send', 'tark1x', '10000')).toBe(1)
    expect(calls.map((c) => c.params.dryRun)).toEqual([true])
  })

  test('--yes: plan, then the real call', async () => {
    calls.length = 0
    expect(await run('onchain', 'sweep', 'bcrt1x', '--fee-rate', '2.5', '--yes')).toBe(0)
    expect(calls).toEqual([
      { method: 'onchain.sweep', params: { address: 'bcrt1x', feeRate: 2.5, force: false, dryRun: true } },
      { method: 'onchain.sweep', params: { address: 'bcrt1x', feeRate: 2.5, force: false } },
    ])
  })

  test('a daemon-side refusal exits 1', async () => {
    expect(await run('ark', 'send', 'bad', '1000', '--dry-run')).toBe(1)
  })

  test('the API wants the cookie', async () => {
    const url = `http://127.0.0.1:${admin.port}/rpc`
    const body = JSON.stringify({ method: 'getinfo', params: {} })
    expect((await fetch(url, { method: 'POST', body })).status).toBe(401)
    expect((await fetch(url, { method: 'POST', body, headers: { authorization: 'Bearer nope' } })).status).toBe(401)
    const ok = await fetch(url, { method: 'POST', body, headers: { authorization: `Bearer ${readFileSync(cookiePath, 'utf8')}` } })
    expect(await ok.json()).toEqual({ result: { network: 'regtest' } })
  })

  test('the cookie goes when the listener stops', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'arkswap-cookie-'))
    const a = startAdmin(stub, { port: 0, cookiePath: join(tmp, 'c'), log: createLogger('error') })
    expect(existsSync(join(tmp, 'c'))).toBe(true)
    a.stop()
    expect(existsSync(join(tmp, 'c'))).toBe(false)
  })
})
