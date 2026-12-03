// The data/config.json `lightning` block: the arkswapd a deployment pins over
// what /setup chose (an operator's in-network address, or regtest). arkswapd
// carries every amount both ways (D11). How it layers with the /setup row —
// and why pinning the Ark server without this block means Ark-only — is
// src/server_config.ts (effectiveServerSet).
//
// Strict on purpose: a typo here would point payments somewhere nobody chose,
// so a malformed block refuses boot instead.

export interface LightningConfig {
  /** arkswapd's API base; its push channel is `${arkswapdUrl}/v1/ws`. */
  arkswapdUrl: string
}

export class LightningConfigError extends Error {}

const isHttpUrl = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\/[^/\s]+/.test(v)

/** The solver-era keys (D11 removed the solver and the emulator) — named so the refusal says why. */
const RETIRED = ['solverUrl', 'solverCard', 'solverCardPath', 'emulatorPubkey']
/** Renamed keys: the swap provider was `subdustd` until 2026-11-29. */
const RENAMED: Record<string, string> = { subdustdUrl: 'arkswapdUrl' }

/** `raw` is the config.json `lightning` value. Returns undefined when the block is absent. */
export function parseLightningConfig(raw: unknown): LightningConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new LightningConfigError('lightning: expected an object')
  const o = raw as Record<string, unknown>
  const problems: string[] = []
  for (const k of Object.keys(o)) {
    if (RETIRED.includes(k)) problems.push(`lightning.${k}: no longer used — arkswapd carries every amount now; remove it`)
    else if (RENAMED[k]) problems.push(`lightning.${k}: renamed — use lightning.${RENAMED[k]} (subdustd is now arkswapd)`)
    else if (k !== 'arkswapdUrl') problems.push(`lightning.${k}: unknown key`)
  }
  if (!isHttpUrl(o.arkswapdUrl)) problems.push('lightning.arkswapdUrl: required http(s) URL')
  if (problems.length > 0) throw new LightningConfigError(`lightning config rejected:\n  - ${problems.join('\n  - ')}`)
  return { arkswapdUrl: (o.arkswapdUrl as string).replace(/\/+$/, '') }
}
