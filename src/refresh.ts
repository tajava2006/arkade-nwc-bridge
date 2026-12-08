// The manual Refresh button's answer: did the Ark server take the refresh?
//
// wallet.settle() resolves only once the round lands (minutes), and its hooks
// stop at "registration_attempt" — just BEFORE registerIntent. A refusal
// (arkd's expiry-gap deferral, or any error) comes back as settle()'s
// rejection, but acceptance has no signal of its own. So the wallet's
// operator provider is tapped: every successful registerIntent is announced,
// and a refresh listens only once its own settle has reached
// "registration_attempt". The wallet runs settles one at a time under its tx
// lock (concurrentSpending is off), so the next registration after that phase
// is this settle's.

export interface IntentTap {
  /** Called with the intent id after every registerIntent the server accepted. */
  onRegistered(listener: (intentId: string) => void): () => void
}

/** Wraps `provider.registerIntent` in place; hand the same provider to Wallet.create. */
export function tapIntentRegistration<P extends { registerIntent: (...args: never[]) => Promise<string> }>(
  provider: P,
): IntentTap {
  const listeners = new Set<(intentId: string) => void>()
  const register = provider.registerIntent.bind(provider) as (...args: Parameters<P['registerIntent']>) => Promise<string>
  provider.registerIntent = (async (...args: Parameters<P['registerIntent']>) => {
    const intentId = await register(...args)
    for (const listener of listeners) {
      try {
        listener(intentId)
      } catch {
        // a listener's bug must not fail the settle it observes
      }
    }
    return intentId
  }) as P['registerIntent']
  return {
    onRegistered(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export type SettleOutcome = { ok: true; txid: string } | { ok: false; err: unknown }

export type RefreshOutcome =
  /** The server accepted the intent; `done` settles when the round lands or fails. */
  | { kind: 'submitted'; done: Promise<SettleOutcome> }
  | { kind: 'settled'; txid: string }
  /** Refused before or at registration — `err` says why. */
  | { kind: 'rejected'; err: unknown }
  /** No answer within the bound; `done` still settles. */
  | { kind: 'no-answer'; done: Promise<SettleOutcome> }

type Phase = 'preparing' | 'registration_attempt'

export async function startRefresh(args: {
  tap: IntentTap
  settle: (hooks: { onPhase: (phase: Phase) => void }) => Promise<string>
  /** How long the caller can wait for the server's answer. */
  answerWithinMs: number
}): Promise<RefreshOutcome> {
  let armed = false
  let accept!: () => void
  const accepted = new Promise<'accepted'>((res) => {
    accept = () => res('accepted')
  })
  const off = args.tap.onRegistered(() => {
    if (armed) accept()
  })
  const done: Promise<SettleOutcome> = args
    .settle({
      onPhase: (phase) => {
        if (phase === 'registration_attempt') armed = true
      },
    })
    .then(
      (txid) => ({ ok: true as const, txid }),
      (err: unknown) => ({ ok: false as const, err }),
    )
  let timer: ReturnType<typeof setTimeout> | undefined
  const noAnswer = new Promise<'no-answer'>((res) => {
    timer = setTimeout(res, args.answerWithinMs, 'no-answer')
  })
  try {
    const first = await Promise.race([done, accepted, noAnswer])
    if (first === 'accepted') return { kind: 'submitted', done }
    if (first === 'no-answer') return { kind: 'no-answer', done }
    return first.ok ? { kind: 'settled', txid: first.txid } : { kind: 'rejected', err: first.err }
  } finally {
    clearTimeout(timer)
    off()
  }
}

/** arkd refuses a refresh while every coin still has a long way to expiry (the expiry-gap rule). */
export const isNotYetDue = (message: string): boolean => /intent deferred/i.test(message)
