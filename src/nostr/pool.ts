import type { AbstractRelay } from 'nostr-tools/abstract-relay'
import { SimplePool } from 'nostr-tools/pool'
import { normalizeURL } from 'nostr-tools/utils'

// The bridge's one SimplePool (core.ts). It differs from the stock pool in
// one place: a relay object may take only itself out of the pool.
//
// nostr-tools (2.25.2 through 2.26.1) gives each relay an onclose that
// deletes the pool's entry by URL, whichever object holds it. A relay
// that hard-closes with subscriptions on it releases them, and the last
// release arms its idle timer (idleTimeout, 20 s) on the dead object. When
// that fires, close() runs onclose again — by then persistent_sub has
// reconnected, so the entry it deletes is the new, healthy relay. That
// relay's socket stays open with our subscriptions on it, pinging every
// 29 s, but the pool no longer knows it: the gate reads the URL as down,
// the watchdog opens another socket, and every drop leaves one more.
// Seen on the phone (P5 soak, 2026-12-12): 17 open sockets for 6 relays,
// six of them to one relay.
export class BridgePool extends SimplePool {
  override ensureRelay(url: string, params?: Parameters<SimplePool['ensureRelay']>[1]): Promise<AbstractRelay> {
    const pending = super.ensureRelay(url, params)
    // super creates and maps a new relay before its first await.
    const key = normalizeURL(url)
    const relay = this.relays.get(key)
    if (relay) {
      relay.onclose = () => {
        if (this.relays.get(key) === relay) this.relays.delete(key)
      }
    }
    return pending
  }
}
