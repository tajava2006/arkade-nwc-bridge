import { isRetryableProviderError } from '@arkade-os/sdk'

// What the bridge can tell about the three services it depends on, from the
// calls it makes anyway — no probe traffic of its own (a phone pays for every
// request). The SDK talks to the Ark server and the chain source every minute
// or so; arkswapd keeps a websocket open with a ping every 30 s.

export type InfraKey = 'ark' | 'lightning' | 'chain'
export type InfraState = 'unknown' | 'up' | 'down' | 'off'

export interface InfraStatus {
  /** Host shown beside it — what this bridge talks to. */
  endpoint?: string
  state: InfraState
  /** Unix seconds of the last state change. */
  since: number
  /** The failure that took it down. */
  error?: string
}

export type InfraSnapshot = Record<InfraKey, InfraStatus>

export interface InfraHealth {
  /** A call reached the service (ok) or could not reach it. */
  observe(key: InfraKey, ok: boolean, err?: unknown): void
  /** For what calls can't say: 'off' when not configured, 'down' when the boot failed. */
  set(key: InfraKey, state: InfraState, error?: string): void
  setEndpoint(key: InfraKey, url: string | undefined): void
  snapshot(): InfraSnapshot
  onChange(cb: (snap: InfraSnapshot) => void): () => void
}

// One unreachable call is a blip on a phone; two in a row is an outage.
const DOWN_AFTER_FAILURES = 2

export function createInfraHealth(now: () => number = () => Math.floor(Date.now() / 1000)): InfraHealth {
  const t0 = now()
  const status: InfraSnapshot = {
    ark: { state: 'unknown', since: t0 },
    lightning: { state: 'unknown', since: t0 },
    chain: { state: 'unknown', since: t0 },
  }
  const failures: Record<InfraKey, number> = { ark: 0, lightning: 0, chain: 0 }
  const listeners = new Set<(snap: InfraSnapshot) => void>()

  const snapshot = (): InfraSnapshot => ({
    ark: { ...status.ark },
    lightning: { ...status.lightning },
    chain: { ...status.chain },
  })
  const set = (key: InfraKey, state: InfraState, error?: string): void => {
    const cur = status[key]
    if (cur.state === state && cur.error === error) return
    status[key] =
      state === cur.state
        ? { ...cur, error }
        : { endpoint: cur.endpoint, state, since: now(), ...(error ? { error } : {}) }
    broadcast()
  }
  const broadcast = (): void => {
    const snap = snapshot()
    for (const cb of listeners) {
      try {
        cb(snap)
      } catch {
        // a listener's bug must not break the caller that observed
      }
    }
  }

  return {
    observe(key, ok, err) {
      if (status[key].state === 'off') return
      if (ok) {
        failures[key] = 0
        set(key, 'up')
        return
      }
      failures[key]++
      if (failures[key] >= DOWN_AFTER_FAILURES) set(key, 'down', describe(err))
    },
    set(key, state, error) {
      failures[key] = 0
      set(key, state, error)
    },
    setEndpoint(key, url) {
      const endpoint = url ? hostOf(url) : undefined
      if (status[key].endpoint === endpoint) return
      status[key] = { ...status[key], endpoint }
      broadcast()
    },
    snapshot,
    onChange(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
}

/**
 * Report the outcome of every call on a provider instance, in place (the
 * wallet already holds the object). A call that throws counts as down only
 * when the server couldn't be reached or answered for — see unreachable().
 * Any other answer, a refusal included ("intent deferred"), means it is
 * there. Streams are not promises and pass through untouched.
 */
export function observeCalls(target: object, report: (ok: boolean, err?: unknown) => void): void {
  // Methods call each other (getInfo inside a POST's retry, …): one failure
  // climbing through two wrapped frames is still one failure.
  const reported = new WeakSet<object>()
  const seen = new Set<string>()
  for (let proto = Object.getPrototypeOf(target); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || seen.has(name)) continue
      seen.add(name)
      const desc = Object.getOwnPropertyDescriptor(proto, name)
      if (!desc || typeof desc.value !== 'function') continue
      // An own property (e.g. an earlier in-place wrap) wins over the prototype.
      const original = (target as Record<string, unknown>)[name] as (...args: unknown[]) => unknown
      ;(target as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
        const result = original.apply(target, args)
        if (result instanceof Promise) {
          result.then(
            () => report(true),
            (err: unknown) => {
              if (typeof err === 'object' && err !== null) {
                if (reported.has(err)) return
                reported.add(err)
              }
              report(!unreachable(err), err)
            },
          )
        }
        return result
      }
    }
  }
}

/**
 * Network failure, timeout, 429 or 5xx — a 502 from the proxy in front of a
 * dead server included. The Ark providers classify these themselves
 * (ProviderUnavailableError); esplora's carry only the status.
 */
export function unreachable(err: unknown): boolean {
  if (isRetryableProviderError(err)) return true
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' && (status === 429 || status >= 500)
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function describe(err: unknown): string | undefined {
  if (err === undefined) return undefined
  const msg = err instanceof Error ? err.message : String(err)
  return msg.length > 160 ? `${msg.slice(0, 157)}…` : msg
}
