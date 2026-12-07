import { configureEventSource, resolveEventSource, type EventSourceFactory } from '@arkade-os/sdk'

// The SDK's server-sent-event streams (the indexer subscription behind the
// ContractWatcher, the batch events of a settlement) read until the server
// closes. A path that dies without a FIN or RST — NAT state dropped, a
// carrier path gone quiet without a network change on a phone — leaves the
// read waiting forever, and nothing reconnects (APP_DESIGN.md §7.2).
//
// arkd writes a heartbeat into every stream it holds open when nothing else
// went out for HEARTBEAT_INTERVAL (60 s by default). So no event for several
// of those means the stream is dead: close it and raise the same error a
// dropped connection raises. The SDK already recovers from that one — the
// ContractWatcher logs "subscription disconnected; reconnecting",
// re-subscribes with backoff and polls every contract; a settlement fails
// and is retried — so the watchdog adds no recovery of its own.

/** Three of arkd's default heartbeats. A server with a slower one costs a reconnect per idle spell, nothing more. */
export const SSE_IDLE_MS = 3 * 60_000

type Listener = (event: MessageEvent) => void

export function withIdleWatchdog(
  inner: EventSourceFactory,
  idleMs: number,
  onIdle: (url: string) => void = () => {},
): EventSourceFactory {
  return (url, headers) => {
    const source = inner(url, headers)
    const errorListeners = new Set<Listener>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let closed = false
    const close = (): void => {
      closed = true
      clearTimeout(timer)
      source.close()
    }
    const arm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (closed) return
        onIdle(url)
        close()
        const event = new Event('error') as MessageEvent
        for (const listener of [...errorListeners]) listener(event)
      }, idleMs)
    }
    source.addEventListener('message', arm)
    arm()
    return {
      addEventListener(type, listener) {
        if (type === 'error') errorListeners.add(listener)
        source.addEventListener(type, listener)
      },
      removeEventListener(type, listener) {
        if (type === 'error') errorListeners.delete(listener)
        source.removeEventListener(type, listener)
      },
      close,
    }
  }
}

let installed = false

/** Every SDK stream in this process gets the watchdog. Idempotent. */
export function installSseWatchdog(): void {
  if (installed) return
  installed = true
  // Resolved before configuring: the SDK's own default (its fetch-based
  // reader on both hosts), which the watchdog then wraps.
  configureEventSource(
    withIdleWatchdog(resolveEventSource(), SSE_IDLE_MS, (url) =>
      console.warn(`sse: nothing from ${url.split('?')[0]} in ${SSE_IDLE_MS / 60_000} min — closing it so the SDK reconnects`),
    ),
  )
}
