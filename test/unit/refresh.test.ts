import { describe, expect, test } from 'bun:test'
import { isNotYetDue, startRefresh, tapIntentRegistration } from '../../src/refresh'

type Phase = 'preparing' | 'registration_attempt'

/** A provider whose registerIntent the test resolves or rejects by hand. */
function fakeProvider() {
  const calls: Array<{ resolve: (id: string) => void; reject: (e: unknown) => void }> = []
  const provider = {
    registerIntent: (_intent: unknown) =>
      new Promise<string>((resolve, reject) => {
        calls.push({ resolve, reject })
      }),
  }
  return { provider, calls }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('tapIntentRegistration', () => {
  test('announces accepted registrations and passes the id through', async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    const seen: string[] = []
    tap.onRegistered((id) => seen.push(id))
    const p = provider.registerIntent({})
    calls[0]!.resolve('intent-1')
    expect(await p).toBe('intent-1')
    expect(seen).toEqual(['intent-1'])
  })

  test('a refused registration is not announced', async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    const seen: string[] = []
    tap.onRegistered((id) => seen.push(id))
    const p = provider.registerIntent({})
    calls[0]!.reject(new Error('intent deferred'))
    await expect(p).rejects.toThrow('intent deferred')
    expect(seen).toEqual([])
  })

  test("a listener's throw does not fail the registration", async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    tap.onRegistered(() => {
      throw new Error('listener bug')
    })
    const p = provider.registerIntent({})
    calls[0]!.resolve('intent-1')
    expect(await p).toBe('intent-1')
  })
})

describe('startRefresh', () => {
  /** A settle that walks the SDK's phases against `provider` and then waits on `round`. */
  function settleVia(provider: { registerIntent: (i: unknown) => Promise<string> }, round: Promise<string>) {
    return async (hooks: { onPhase: (phase: Phase) => void }) => {
      hooks.onPhase('preparing')
      await tick()
      hooks.onPhase('registration_attempt')
      await provider.registerIntent({})
      return round
    }
  }

  test('accepted intent → submitted, and done carries the round result', async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    let landRound!: (txid: string) => void
    const round = new Promise<string>((r) => (landRound = r))
    const pending = startRefresh({ tap, settle: settleVia(provider, round), answerWithinMs: 1000 })
    await tick()
    await tick()
    calls[0]!.resolve('intent-1')
    const out = await pending
    expect(out.kind).toBe('submitted')
    landRound('commit-txid')
    if (out.kind !== 'submitted') throw new Error('unreachable')
    expect(await out.done).toEqual({ ok: true, txid: 'commit-txid' })
  })

  test('deferred intent → rejected with the server reason', async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    const pending = startRefresh({ tap, settle: settleVia(provider, new Promise(() => {})), answerWithinMs: 1000 })
    await tick()
    await tick()
    calls[0]!.reject(new Error('INVALID_INTENT_PROOF (23): intent deferred: no input warrants a settlement now'))
    const out = await pending
    expect(out.kind).toBe('rejected')
    if (out.kind !== 'rejected') throw new Error('unreachable')
    expect(isNotYetDue(String((out.err as Error).message))).toBe(true)
  })

  test('a failure before registration → rejected', async () => {
    const tap = tapIntentRegistration(fakeProvider().provider)
    const out = await startRefresh({
      tap,
      settle: async () => {
        throw new Error('esplora unreachable')
      },
      answerWithinMs: 1000,
    })
    expect(out.kind).toBe('rejected')
  })

  test("another settle's registration before ours reaches the attempt is ignored", async () => {
    const { provider, calls } = fakeProvider()
    const tap = tapIntentRegistration(provider)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const pending = startRefresh({
      tap,
      settle: async (hooks) => {
        hooks.onPhase('preparing')
        await gate // still preparing
        hooks.onPhase('registration_attempt')
        await provider.registerIntent({})
        return new Promise<string>(() => {})
      },
      answerWithinMs: 50,
    })
    // someone else's intent lands while ours is still preparing
    const other = provider.registerIntent({})
    calls[0]!.resolve('someone-else')
    await other
    const out = await pending
    expect(out.kind).toBe('no-answer')
    release()
  })

  test('no answer in time → no-answer, done still settles', async () => {
    const tap = tapIntentRegistration(fakeProvider().provider)
    let land!: (txid: string) => void
    const out = await startRefresh({
      tap,
      settle: () => new Promise<string>((r) => (land = r)),
      answerWithinMs: 10,
    })
    expect(out.kind).toBe('no-answer')
    land('late-txid')
    if (out.kind !== 'no-answer') throw new Error('unreachable')
    expect(await out.done).toEqual({ ok: true, txid: 'late-txid' })
  })

  test('a round that lands before the tap fires → settled', async () => {
    const tap = tapIntentRegistration(fakeProvider().provider)
    const out = await startRefresh({ tap, settle: async () => 'fast-txid', answerWithinMs: 1000 })
    expect(out).toEqual({ kind: 'settled', txid: 'fast-txid' })
  })
})
