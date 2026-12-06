import * as defaults from './defaults'
import { parseLightningConfig } from './lightning_config'

export type { Network } from './defaults'

/** What the core reads at run time. The host resolves it (configFrom) from its overrides. */
export interface Config {
  network: defaults.Network
  arkServerUrl: string
  esploraUrls: readonly string[]
  /**
   * Replace the public bootstrap + fallback relay lists with these (a private
   * relay deployment, or regtest). The bridge then opens no other relay.
   * Unset = the static defaults in defaults.ts.
   */
  nostrRelays?: readonly string[]
  /** What the web UI's CSRF / Host guards compare a request against. */
  httpBind: string
  httpPort: number
}

/**
 * An optional override file, as the host parsed it. On the desktop it is
 * data/config.json (src/host/bun_config.ts finds and reads it) — it exists so
 * a docker-compose deployment can point the bridge at an in-network ASP or
 * rebind off 127.0.0.1 without touching source, while a vanilla clone keeps
 * zero-config behavior because the file simply isn't there. Any Config field
 * present overrides the default; `lightning` pins arkswapd
 * (src/lightning_config.ts); `dbPath` means something only to a host that
 * stores the database in a file.
 */
export type ConfigOverrides = Partial<Config> & { dbPath?: string; lightning?: unknown }

export function configFrom(overrides: ConfigOverrides): Config {
  return {
    network: overrides.network ?? defaults.NETWORK,
    arkServerUrl: overrides.arkServerUrl ?? defaults.ARK_SERVER_URL,
    esploraUrls:
      overrides.esploraUrls && overrides.esploraUrls.length > 0
        ? overrides.esploraUrls
        : defaults.ESPLORA_URLS,
    nostrRelays: overrides.nostrRelays && overrides.nostrRelays.length > 0 ? overrides.nostrRelays : undefined,
    httpBind: overrides.httpBind ?? defaults.HTTP_BIND,
    httpPort: overrides.httpPort ?? defaults.HTTP_PORT,
  }
}

/** The server set as the overrides pin it: either field undefined when not pinned. */
export interface ServerOverrides {
  arkServerUrl?: string
  /** From the `lightning` block (src/lightning_config.ts). */
  arkswapdUrl?: string
}

/**
 * The server set from the overrides only. Kept apart from configFrom so
 * resolveServerSet (src/server_config.ts) can layer it over the fresh-start
 * row: overrides > row > defaults.ts. Throws on a malformed `lightning`
 * block — boot must not guess at payment endpoints.
 */
export function serverOverridesFrom(overrides: ConfigOverrides): ServerOverrides {
  const lightning = parseLightningConfig(overrides.lightning)
  return { arkServerUrl: overrides.arkServerUrl, arkswapdUrl: lightning?.arkswapdUrl }
}
