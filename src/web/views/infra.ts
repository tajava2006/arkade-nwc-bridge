import { html, type RawHtml } from '../../lib/html'
import type { InfraKey, InfraSnapshot, InfraStatus } from '../../infra_health'
import { localTime } from './ui'

const ROWS: { key: InfraKey; label: string; whenDown: string }[] = [
  {
    key: 'ark',
    label: 'Ark server',
    whenDown: 'Sending, receiving, Lightning and refresh are stopped. The balance is the last one the bridge knew.',
  },
  {
    key: 'lightning',
    label: 'Lightning (arkswapd)',
    whenDown: 'Lightning payments and invoices fail. Ark and on-chain sends still work.',
  },
  {
    key: 'chain',
    label: 'Chain data',
    whenDown: "New on-chain deposits aren't seen or converted until it's back. Everything else still works.",
  },
]

function badge(s: InfraStatus): RawHtml {
  switch (s.state) {
    case 'up':
      return html`<span class="relay-pill ok">● up</span>`
    case 'down':
      return html`<span class="relay-pill down" title="${s.error ?? ''}">○ down since ${localTime(s.since * 1000)}</span>`
    case 'off':
      return html`<span class="relay-pill down">not set — Ark only</span>`
    default:
      return html`<span class="relay-pill partial">… checking</span>`
  }
}

/**
 * The services panel's rows — swapped whole into [data-infra] on every
 * state change (infra-status SSE). States come from the calls the bridge
 * makes anyway (src/infra_health.ts), so "up" means a recent call got an
 * answer, not that a probe ran just now.
 */
export function renderInfraFragment(snap: InfraSnapshot): RawHtml {
  return html`${ROWS.map(({ key, label, whenDown }) => {
    const s = snap[key]
    return html`<div class="relay-panel-row">
        <span><span class="relay-panel-label">${label}</span> <span class="muted">${s.endpoint ?? ''}</span></span>
        ${badge(s)}
      </div>
      ${s.state === 'down' ? html`<div class="muted" style="margin:0 0 0.4em;">${whenDown}</div>` : ''}`
  })}`
}

/** What each service is for and what stops without it — checked against the code paths, not guessed. */
export function infraExplainer(): RawHtml {
  return html`<details>
    <summary class="muted">What stops when one is down</summary>
    <p><strong>Ark server</strong> — runs your Ark coins. Every send, receive and refresh goes
      through it; so does Lightning (each swap settles on Ark) and sending on-chain (the server pays
      it out). While it's down none of that works. The balance shows what the bridge last knew, and
      the exit proofs it already copied stay on this device. Coins expire — the Exit tab shows each
      one's date. If the server stays down as that date nears, take them out on-chain yourself from
      the Exit tab: that needs no server. A bridge that starts while the server is unreachable opens
      in exit mode and keeps retrying every minute.</p>
    <p><strong>Lightning (arkswapd)</strong> — swaps between Lightning and Ark. While it's down,
      paying and receiving over Lightning fail (NWC payments and invoices, the noffer, zaps). Ark,
      on-chain and refresh carry on. A payment already in flight is safe: if it never got paid, its
      coins come back after the swap's timeout through the Ark server alone.</p>
    <p><strong>Chain data</strong> — reads the Bitcoin chain. While it can't be read, new deposits
      to your on-chain address aren't seen: not recorded in History and not converted to Ark coins
      until it's back (they wait on-chain, safe). Refresh still renews your Ark coins without them.
      Ark payments, Lightning and on-chain sends don't use it. Unilateral exit and the on-chain side
      of a swap read the chain too; they try a backup source on their own.</p>
  </details>`
}
