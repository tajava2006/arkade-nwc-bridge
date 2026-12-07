import type { Db } from './db'
import { RestArkProvider } from '@arkade-os/sdk'
import * as defaults from './defaults'
import type { Network } from './defaults'
import type { ServerOverrides } from './config'

// bridge_server (migration v4, arkswapd_url v7): the Ark server (arkd) and its
// Lightning swap server (arkswapd), chosen once at the first /setup and then
// frozen. There is no multi-server wallet; changing servers means draining
// funds and starting over from a fresh sqlite. Exactly one row (id=1), CRUD
// mirrors src/exit/dest.ts. The row's boltz_url column is a leftover of the
// Boltz era (NOT NULL, migrations are append-only): written empty, never read.
//
// The value actually used at runtime is resolveServerSet(), which layers the
// row under the data/config.json override: data/config.json > row > defaults.ts.
// network/esplora are NOT stored here.

export interface ServerSet {
  arkServerUrl: string
  /**
   * arkswapd's API base. Undefined = Ark-only: a data/config.json that pins the
   * Ark server without a `lightning` block (the exit drill), or a pre-v7 row on
   * someone else's Ark server.
   */
  arkswapdUrl?: string
}

interface Row {
  ark_url: string
  arkswapd_url: string | null
}

/** The fresh-start row, or null before the first /setup writes it. */
export function getServerRow(db: Db): ServerSet | null {
  const row = db
    .query<Row, []>('SELECT ark_url, arkswapd_url FROM bridge_server WHERE id = 1')
    .get()
  if (!row) return null
  return row.arkswapd_url ? { arkServerUrl: row.ark_url, arkswapdUrl: row.arkswapd_url } : { arkServerUrl: row.ark_url }
}

/** Write the single row (id=1). Upsert so a grandfather backfill is idempotent. */
export function setServerRow(db: Db, set: ServerSet): void {
  db.query(
    `INSERT INTO bridge_server (id, ark_url, boltz_url, arkswapd_url, created_at)
     VALUES (1, ?, '', ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       ark_url = excluded.ark_url, boltz_url = '', arkswapd_url = excluded.arkswapd_url,
       created_at = excluded.created_at`,
  ).run(set.arkServerUrl, set.arkswapdUrl ?? null, Math.floor(Date.now() / 1000))
}

/** Remove the row — the rollback half of a failed /setup (with the account). */
export function clearServerRow(db: Db): void {
  db.query('DELETE FROM bridge_server WHERE id = 1').run()
}

/**
 * The set a row (or /setup's pick, before it is written) runs on. Pure.
 *
 * The two URLs travel as a pair — an arkswapd swaps on one Ark server only:
 *  - data/config.json pinning the Ark server pins Lightning too: its
 *    `lightning` block, absent = Ark-only. Otherwise a regtest config would
 *    inherit the operator's mainnet arkswapd from the row or the defaults.
 *  - the operator's arkswapd is the default only beside the operator's Ark
 *    server (a pre-v7 row has no arkswapd of its own).
 */
export function effectiveServerSet(row: ServerSet | null, override: ServerOverrides): ServerSet {
  if (override.arkServerUrl) {
    return override.arkswapdUrl
      ? { arkServerUrl: override.arkServerUrl, arkswapdUrl: override.arkswapdUrl }
      : { arkServerUrl: override.arkServerUrl }
  }
  const arkServerUrl = row?.arkServerUrl ?? defaults.ARK_SERVER_URL
  const arkswapdUrl =
    override.arkswapdUrl ??
    row?.arkswapdUrl ??
    (arkServerUrl === defaults.ARK_SERVER_URL ? defaults.ARKSWAPD_URL : undefined)
  return arkswapdUrl ? { arkServerUrl, arkswapdUrl } : { arkServerUrl }
}

/**
 * The effective server set for this process (effectiveServerSet over the
 * stored row). A data/config.json that overrides a disagreeing row is logged
 * rather than hidden. The override is a parameter so the precedence is
 * unit-testable without a file.
 */
export function resolveServerSet(db: Db, override: ServerOverrides): ServerSet {
  const row = getServerRow(db)
  if (row && override.arkServerUrl && override.arkServerUrl !== row.arkServerUrl) {
    console.warn(
      `server: data/config.json arkServerUrl (${override.arkServerUrl}) overrides the ` +
        `fresh-start row (${row.arkServerUrl})`,
    )
  }
  if (row?.arkswapdUrl && override.arkswapdUrl && override.arkswapdUrl !== row.arkswapdUrl) {
    console.warn(
      `server: data/config.json lightning.arkswapdUrl (${override.arkswapdUrl}) overrides the ` +
        `fresh-start row (${row.arkswapdUrl})`,
    )
  }
  return effectiveServerSet(row, override)
}

/**
 * `unreachable`: the server didn't answer at all, as opposed to answering
 * wrong. /setup refuses both; an import proceeds past the first, because a
 * restore must work while the server is down (that is when the exit tab is
 * needed).
 */
export type ValidateResult = { ok: true } | { ok: false; reason: string; unreachable?: true }

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * Validate a server set *before* the choice is committed. Because the choice is
 * immutable (change = drain + fresh sqlite), a bad URL here would brick the
 * install, so we fail loudly at /setup instead of at first use.
 *
 * The load-bearing check is the network assert: a wrong-network arkd can look
 * "connected" and silently hand back addresses on a chain the operator's funds
 * will never reach — the exact way to lose money quietly. arkd's getInfo
 * carries the network (same field src/atomic_*.ts read as `info.network`).
 * Then the pairing (checkSwapPairing), when the set has an arkswapd.
 */
export async function validateServerSet(set: ServerSet, network: Network): Promise<ValidateResult> {
  let arkNetwork: string
  let arkSignerPubkey: string
  try {
    const info = await withTimeout(
      new RestArkProvider(set.arkServerUrl).getInfo(),
      10_000,
      'Ark server getInfo',
    )
    arkNetwork = info.network
    arkSignerPubkey = info.signerPubkey
  } catch (err) {
    return { ok: false, reason: `Ark server unreachable at ${set.arkServerUrl}: ${errMsg(err)}`, unreachable: true }
  }
  if (arkNetwork !== network) {
    return {
      ok: false,
      reason:
        `Ark server reports network '${arkNetwork}', but this bridge runs '${network}'. ` +
        `Point it at a '${network}' Ark server (or reset the bridge's network in defaults.ts).`,
    }
  }
  if (set.arkswapdUrl) return checkSwapPairing(set.arkswapdUrl, network, arkSignerPubkey)
  return { ok: true }
}

/** A signer key as arkd and arkswapd serve it (33-byte compressed hex), compared x-only. */
const xOnlyHex = (key: string): string => {
  const k = key.trim().toLowerCase()
  return k.length === 66 ? k.slice(2) : k
}

/**
 * Does this arkswapd swap on the Ark server we chose? It names its Ark server by
 * the signer key (`GET /v1/swap/info`) — the URLs can't be compared, since an
 * operator's arkswapd usually reaches its arkd at an in-network address. A
 * mismatched pair fails without losing money, but slowly: a send funds the swap
 * on our Ark server, arkswapd can't see it there and refuses to pay, and the
 * funds wait for the refund at T (days); a receive is never funded and the
 * payer's HTLC waits as long.
 */
export async function checkSwapPairing(
  arkswapdUrl: string,
  network: Network,
  arkSignerPubkey: string,
): Promise<ValidateResult> {
  const url = `${arkswapdUrl}/v1/swap/info`
  let body: { network?: unknown; arkSignerPubkey?: unknown }
  try {
    const res = await withTimeout(fetch(url), 10_000, 'arkswapd /v1/swap/info')
    if (!res.ok) {
      const hint = res.status === 404 ? ' (not an arkswapd, or one too old to say which Ark server it swaps on)' : ''
      return { ok: false, reason: `Lightning swap server at ${arkswapdUrl} answered HTTP ${res.status}${hint}` }
    }
    body = (await res.json()) as typeof body
  } catch (err) {
    return { ok: false, reason: `Lightning swap server unreachable at ${arkswapdUrl}: ${errMsg(err)}`, unreachable: true }
  }
  if (body.network !== network) {
    return {
      ok: false,
      reason: `Lightning swap server at ${arkswapdUrl} runs on '${String(body.network)}', but this bridge runs '${network}'.`,
    }
  }
  if (typeof body.arkSignerPubkey !== 'string' || xOnlyHex(body.arkSignerPubkey) !== xOnlyHex(arkSignerPubkey)) {
    return {
      ok: false,
      reason:
        `Lightning swap server at ${arkswapdUrl} swaps on a different Ark server ` +
        `(signer ${String(body.arkSignerPubkey).slice(0, 16)}…, ours ${arkSignerPubkey.slice(0, 16)}…). ` +
        `Use the swap server run by the operator of the Ark server you chose.`,
    }
  }
  return { ok: true }
}
