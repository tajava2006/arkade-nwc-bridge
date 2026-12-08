import { describe, expect, test } from 'bun:test'
import { FloatLock, FloatRenewer, evenPlan, recoverableAtLeastDust, renewalAnchored, shapePlan } from '../../packages/arkswapd/float'

const ctx = (subtotal: number, over: { fee?: number; assets?: boolean } = {}) => ({
  subtotal: BigInt(subtotal),
  dust: 330n,
  outputFeeOn: () => BigInt(over.fee ?? 0),
  hasAssets: over.assets ?? false,
})
const silent = { debug() {}, info() {}, warn() {}, error() {} } as never

describe('evenPlan — the operator reshapes the float into n coins', () => {
  test('n even pieces, the remainder on the first; the sum matches', () => {
    const p = evenPlan(ctx(285_000), 8)
    expect(p).toHaveLength(8)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(285_000n)
    expect(new Set(p.slice(1)).size).toBe(1)
  })
  test('output fees come off the subtotal', () => {
    const p = evenPlan(ctx(10_000, { fee: 10 }), 4)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(10_000n - 40n)
  })
  test('fewer pieces when n would put one under dust; one when even two can’t', () => {
    expect(evenPlan(ctx(1_000), 8)).toHaveLength(3) // 333 each
    expect(evenPlan(ctx(500), 4)).toEqual([500n])
  })
})

describe('shapePlan — a renewal keeps the float shape', () => {
  test('one output per coin at its own value (receives spend whole coins)', () => {
    expect(shapePlan([2000, 100_000, 2000], ctx(104_000), 16)).toEqual([100_000n, 2000n, 2000n])
  })

  test('sub-dust value and fee differences fold into the largest piece', () => {
    expect(shapePlan([5000, 7, 2000], ctx(7007), 16)).toEqual([5007n, 2000n])
    expect(shapePlan([5000, 2000], ctx(7000, { fee: 10 }), 16)).toEqual([4980n, 2000n])
  })

  test('past maxOutputs the smallest pieces merge; the sum always matches', () => {
    const p = shapePlan([1000, 1000, 1000, 1000], ctx(4000), 2)
    expect(p).toHaveLength(2)
    expect(p.reduce((a, b) => a + b, 0n)).toBe(4000n)
    expect(p.every((x) => x >= 330n)).toBe(true)
  })

  test('assets or nothing above dust: one piece', () => {
    expect(shapePlan([5000, 2000], ctx(7000, { assets: true }), 16)).toEqual([7000n])
    expect(shapePlan([100, 200], ctx(300), 16)).toEqual([300n])
  })
})

describe('FloatLock', () => {
  test('runs one picker at a time, in order, and survives a throw', async () => {
    const lock = new FloatLock()
    const order: string[] = []
    const slow = lock.run(async () => {
      order.push('a+')
      await Bun.sleep(20)
      order.push('a-')
    })
    const failing = lock.run(async () => {
      order.push('b')
      throw new Error('boom')
    })
    const after = lock.run(async () => order.push('c'))
    await slow
    await expect(failing).rejects.toThrow('boom')
    await after
    expect(order).toEqual(['a+', 'a-', 'b', 'c'])
  })
})

// A float coin as the SDK lists it: `secs` of batch life left (negative = past
// expiry), swept when arkd marks it so (every sub-dust coin is, from birth).
const coin = (value: number, secs: number, swept = false) =>
  ({ txid: `t${value}`, vout: 0, value, isUnrolled: false, isSwept: swept, expiresAt: new Date(Date.now() + secs * 1000) }) as never
const DAY = 86_400

describe('renewalAnchored — only a round arkd admits is asked for', () => {
  test('a dust+ coin inside the threshold anchors the renewal', () => {
    expect(renewalAnchored([coin(5000, DAY), coin(44, 30 * DAY, true)], 330n, 3 * DAY * 1000)).toBe(true)
  })
  test('sub-dust change alone does not, however much of it there is', () => {
    const change = Array.from({ length: 20 }, (_, i) => coin(40 + i, 30 * DAY, true))
    expect(renewalAnchored(change, 330n, 3 * DAY * 1000)).toBe(false)
  })
  test('a dust+ coin with its expiry still far off does not', () => {
    expect(renewalAnchored([coin(5000, 20 * DAY)], 330n, 3 * DAY * 1000)).toBe(false)
  })
  test('a swept or expired coin does not (it can only ride along)', () => {
    expect(renewalAnchored([coin(5000, DAY, true), coin(5000, -60)], 330n, 3 * DAY * 1000)).toBe(false)
  })
})

describe('recoverableAtLeastDust', () => {
  test('a swept or expired real coin is worth a recovery; sub-dust is not', () => {
    expect(recoverableAtLeastDust([coin(5000, DAY, true)], 330n)).toBe(true)
    expect(recoverableAtLeastDust([coin(5000, -60)], 330n)).toBe(true)
    expect(recoverableAtLeastDust([coin(44, 30 * DAY, true), coin(300, 30 * DAY, true)], 330n)).toBe(false)
    expect(recoverableAtLeastDust([coin(5000, DAY)], 330n)).toBe(false)
  })
})

describe('FloatRenewer', () => {
  const dust = async () => 330n

  test('renews due coins under the lock with the shape plan; idle when nothing is due', async () => {
    const calls: { threshold?: number; plan?: bigint[] }[] = []
    let due = [coin(100_000, 600), coin(2000, 600)]
    let recoveries = 0
    const manager = {
      getExpiringVtxos: async () => due as never,
      renewVtxos: async (_cb: undefined, o?: { thresholdSeconds?: number; split?: { plan(c: never): readonly bigint[] } }) => {
        calls.push({ threshold: o?.thresholdSeconds, plan: [...o!.split!.plan(ctx(102_000) as never)] })
        return 'round-1'
      },
      recoverVtxos: async () => {
        recoveries++
        throw new Error('No recoverable VTXOs found')
      },
    }
    const r = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 1320, dust, log: silent })
    expect(await r.pass()).toEqual({ renewed: 'round-1' })
    expect(calls).toEqual([{ threshold: 1320, plan: [100_000n, 2000n] }])
    due = []
    expect(await r.pass()).toEqual({})
    expect(calls).toHaveLength(1)
    expect(recoveries).toBe(0)
  })

  test('a failing renewal never throws out of the pass (the swap scan must go on)', async () => {
    const manager = {
      getExpiringVtxos: async () => {
        throw new Error('arkd down')
      },
      renewVtxos: async () => 'x',
      recoverVtxos: async () => {
        throw new Error('arkd down')
      },
    }
    const r = new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 10, dust, log: silent })
    expect(await r.pass()).toEqual({})
  })

  test('sub-dust change and far-off coins ask arkd for nothing (no deferred round every pass)', async () => {
    const asked: string[] = []
    const warns: string[] = []
    const log = { debug() {}, info() {}, warn: (m: string) => warns.push(m), error() {} } as never
    const manager = {
      // the SDK's due list: sub-dust change totalling over dust, nothing near expiry
      getExpiringVtxos: async () => [coin(200, 20 * DAY, true), coin(250, 20 * DAY, true)] as never,
      renewVtxos: async () => {
        asked.push('renew')
        throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
      },
      recoverVtxos: async () => {
        asked.push('recover')
        throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
      },
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log }).pass()).toEqual({})
    expect(asked).toEqual([])
    expect(warns).toEqual([])
  })

  test('a deferral is not a failure: no warning', async () => {
    const warns: string[] = []
    const log = { debug() {}, info() {}, warn: (m: string) => warns.push(m), error() {} } as never
    const deferred = async () => {
      throw new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now')
    }
    const manager = {
      getExpiringVtxos: async () => [coin(5000, 600), coin(5000, DAY, true)] as never,
      renewVtxos: deferred,
      recoverVtxos: deferred,
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log }).pass()).toEqual({})
    expect(warns).toEqual([])
  })

  test('a swept real coin with nothing to renew is recovered on its own', async () => {
    const manager = {
      getExpiringVtxos: async () => [coin(5000, DAY, true)] as never,
      renewVtxos: async () => 'never',
      recoverVtxos: async () => 'round-r',
    }
    expect(await new FloatRenewer({ manager, lock: new FloatLock(), thresholdSecs: 3 * DAY, dust, log: silent }).pass()).toEqual({ recovered: 'round-r' })
  })
})
