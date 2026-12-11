import { describe, expect, test } from 'bun:test'
import { Wallet } from '@arkade-os/sdk'

import { tolerateBoardingReads } from '../../src/boarding_reads'

type Coins = Awaited<ReturnType<Wallet['getBoardingUtxos']>>
const coin = { txid: 'aa'.repeat(32), vout: 0, value: 5000, status: { confirmed: true } } as unknown as Coins[number]

function fakeWallet(read: () => Promise<Coins>) {
  return {
    getBoardingUtxos: read,
    getSelectableBoardingUtxoGroups: async () =>
      [{ serverPubKey: 'aa', coins: await read() }] as unknown as Awaited<ReturnType<Wallet['getSelectableBoardingUtxoGroups']>>,
  }
}

describe('tolerateBoardingReads', () => {
  test('passes a good read through', async () => {
    const w = fakeWallet(async () => [coin])
    tolerateBoardingReads(w, { log: () => {} })
    expect(await w.getBoardingUtxos()).toEqual([coin])
  })

  test('a failed read answers [] and logs once; strict still throws', async () => {
    let t = 0
    const logs: string[] = []
    const w = fakeWallet(async () => {
      throw new Error('esplora down')
    })
    const reads = tolerateBoardingReads(w, { log: (m) => logs.push(m), now: () => t })
    expect(await w.getBoardingUtxos()).toEqual([])
    t += 61_000
    expect(await w.getBoardingUtxos()).toEqual([])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('esplora down')
    await expect(reads.strict()).rejects.toThrow('esplora down')
  })

  test('after a failure it skips the network for a minute, then tries again', async () => {
    let t = 0
    let calls = 0
    let up = false
    const logs: string[] = []
    const w = fakeWallet(async () => {
      calls++
      if (!up) throw new Error('down')
      return [coin]
    })
    tolerateBoardingReads(w, { log: (m) => logs.push(m), now: () => t })
    await w.getBoardingUtxos()
    t += 30_000
    expect(await w.getBoardingUtxos()).toEqual([])
    expect(calls).toBe(1)
    up = true
    t += 31_000
    expect(await w.getBoardingUtxos()).toEqual([coin])
    expect(calls).toBe(2)
    expect(logs.at(-1)).toContain('readable again')
  })

  // The SDK's own methods must reach the wrapper: they call
  // this.getBoardingUtxos(), and an own property shadows the prototype's.
  describe('through the SDK Wallet prototype', () => {
    const failingWallet = () => {
      const w = Object.create(Wallet.prototype) as Wallet
      const down = async (): Promise<never> => {
        throw new Error('esplora down')
      }
      Object.assign(w, {
        getBoardingUtxos: down,
        getSelectableBoardingUtxoGroups: down,
        _pendingSpendOutpoints: new Set<string>(),
      })
      tolerateBoardingReads(w, { log: () => {} })
      return w
    }

    test('getSelectableBoardingUtxos (no-arg settle, onboard) gets []', async () => {
      expect(await failingWallet().getSelectableBoardingUtxos()).toEqual([])
    })

    test('the renewal poll (VtxoManager) gets no groups', async () => {
      expect(await failingWallet().getSelectableBoardingUtxoGroups()).toEqual([])
    })

    test('getBalance goes on with the VTXOs', async () => {
      const w = failingWallet()
      let boardingSeen: unknown = 'unset'
      Object.assign(w, {
        contractSnapshot: async () => [],
        balanceFromSnapshot: async (boarding: unknown) => {
          boardingSeen = boarding
          return { total: 0 }
        },
      })
      expect(await w.getBalance()).toEqual({ total: 0 } as never)
      expect(boardingSeen).toEqual([])
    })
  })
})
