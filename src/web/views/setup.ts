import { html, raw, type RawHtml } from '../../lib/html'
import { layout } from './layout'
import { ARK_SERVER_URL, ARKSWAPD_URL } from '../../defaults'

export type ServerChoice = 'hoppe' | 'custom'

export function setupView(args?: {
  error?: string
  pastedNsec?: string
  // Which server radio is checked. Default the operator's own (`hoppe`).
  choice?: ServerChoice
  // Custom inputs, preserved across error re-renders.
  customArk?: string
  customSwap?: string
  // data/config.json pins the Ark server (and with it Lightning) → it overrides the chosen row at runtime.
  configPinned?: boolean
  // The host can open a backup image → offer the restore form.
  canImport?: boolean
  importError?: string
  // The host knew this storage held this npub, and the database has none.
  lostAccount?: string
}): RawHtml {
  const choice = args?.choice ?? 'hoppe'
  const checked = (c: ServerChoice): RawHtml | null => (choice === c ? raw('checked') : null)
  if (args?.lostAccount) return storageLostView(args.lostAccount, args.importError)
  return layout({
    title: 'Welcome',
    current: 'setup',
    body: html`
      <style>
        /* Setup fills the page like the intro instead of the global 420px form
           cap that left it in the left half; inputs stay a sane width. */
        form.setup-form { max-width: none }
        .setup-form input { max-width: 34rem }
        .setup-actions { display: flex; gap: 0.6rem; flex-wrap: wrap }
        .setup-server label.opt { display: block; margin: 0.7rem 0 0.1rem; font-weight: 600 }
        .setup-server .note { margin: 0.15rem 0 0.2rem 1.5rem }
        .setup-custom { margin: 0.4rem 0 0 1.5rem }
      </style>

      <div style="border:2px solid #c00; background:#fff5f5; color:#900; padding:0.75rem 0.95rem; border-radius:6px; margin:0 0 1.1rem; line-height:1.5">
        <strong>⚠️ Proof-of-concept wallet — not audited.</strong> This wallet exists to
        demonstrate unilateral exit. It has <strong>not</strong> been security-audited,
        and the Ark protocol it is built on is itself <strong>not battle-tested</strong>.
        Putting a meaningful amount of money in here is <strong>not recommended</strong> —
        treat it as a wallet for small, everyday spending amounts only.
      </div>

      <p>This bridge needs the Ark server it will talk to, that server's Lightning swap server, and an Ark identity (nsec). All are set once, here. The <strong>server choice is then locked to this wallet</strong> — changing it means draining the funds and starting over from a fresh database (there is no multi-server wallet). The nsec is stored in this bridge's SQLite database. No page shows it again after this flow; the one way it leaves is inside the database copy the Backup tab downloads.</p>

      ${args?.error ? html`<p style="color:#c00"><strong>${args.error}</strong></p>` : null}

      <form action="/setup" method="post" class="setup-form">
        <div class="setup-server">
          <h2>Server</h2>
          ${args?.configPinned
            ? html`<p class="note bad"><code>data/config.json</code> pins the Ark server — and with it Lightning (its <code>lightning</code> block; none = Ark-only) — so it overrides this choice at runtime. What you pick here is only recorded.</p>`
            : null}

          <label class="opt"><input type="radio" name="server_choice" value="hoppe" ${checked('hoppe')} /> This bridge's operator — recommended</label>
          <p class="note muted">${ARK_SERVER_URL}<br />${ARKSWAPD_URL}<br />Lightning runs on the operator's own atomic swap server, so <strong>any amount, down to a 1-sat zap</strong>, works in both directions, with no third party in the refund path.</p>
          <p class="note muted">A one-person server, so liquidity is finite: <strong>sending out of Ark</strong> — a cooperative offboard to the chain, or a Lightning payment — is capped at what the operator has stocked. That does <strong>not</strong> make it custodial. In Ark your ownership is the <strong>unilateral-exit</strong> right, not the operator's cooperation: whatever the server's liquidity, you can move <strong>every sat you put here</strong> onto the chain yourself, without the operator — only <em>cooperative</em> exit is liquidity-bound. Funds coming <strong>in</strong> have no cap.</p>

          <label class="opt"><input type="radio" name="server_choice" value="custom" ${checked('custom')} /> Custom — another operator's Ark server and swap server</label>
          <p class="note muted">Both from the same operator: a swap server works only on its own Ark server. Setup checks the pair, because a mismatched one would hold every Lightning send's funds until its refund, days later. (The fields below are used only with this option.)</p>
          <div class="setup-custom">
            <label>
              Ark server URL
              <input type="text" name="ark_url" placeholder="https://ark.example.com" value="${args?.customArk ?? ''}" autocomplete="off" spellcheck="false" />
            </label>
            <label>
              Lightning swap server (arkswapd) URL
              <input type="text" name="arkswapd_url" placeholder="https://swap.example.com" value="${args?.customSwap ?? ''}" autocomplete="off" spellcheck="false" />
            </label>
          </div>
        </div>

        <h2>Identity</h2>
        <p class="muted">Paste an existing nsec (from your Arkade Wallet backup — delegation must be disabled, see README — or any nostr key you control) and use it, or leave it blank and generate a fresh one. A generated key is shown on the next screen so you can back it up. After that it appears only when you ask on the Backup tab, behind a confirmation (on a desktop, <code>bun run show-nsec</code> prints it too).</p>
        <label>
          nsec1… (or 64-char hex)
          <input
            type="text"
            name="nsec"
            placeholder="nsec1..."
            value="${args?.pastedNsec ?? ''}"
            autocomplete="off"
            spellcheck="false"
          />
        </label>
        <div class="setup-actions">
          <button type="submit" name="mode" value="paste">Use this nsec</button>
          <button type="submit" name="mode" value="generate">Generate new nsec</button>
        </div>
      </form>

      ${args?.canImport
        ? html`
            <h2 id="import">Or restore a backup</h2>
            <p class="muted">A file from the <strong>Backup</strong> tab — of this app or of a desktop bridge — brings the whole wallet back: the key, the server it runs on, the connections, swaps in progress, history and the exit vault. The server choice above doesn't apply; the backup's own goes with it.</p>
            ${args.importError ? html`<p style="color:#c00"><strong>${args.importError}</strong></p>` : null}
            ${restoreForm()}
          `
        : null}
    `,
  })
}

function restoreForm(): RawHtml {
  return html`
    <form action="/setup/import" method="post" enctype="multipart/form-data" class="setup-form">
      <label>
        Backup file
        <input type="file" name="backup" />
      </label>
      <label style="font-weight:normal">
        <input type="checkbox" name="one_instance" />
        The bridge this backup came from is stopped and won't run again.
      </label>
      <p class="muted">Two bridges on one key both answer NWC requests and both refresh the same coins, racing each other. Moving a wallet is: back up, restore here, then stop the old one for good.</p>
      <div class="setup-actions">
        <button type="submit">Restore</button>
      </div>
    </form>
  `
}

// The host recorded an account here and the database came up empty: the
// storage went away underneath (APP_DESIGN.md §5.3). Not a new install, so no
// new wallet is offered — only the restore.
function storageLostView(npub: string, importError: string | undefined): RawHtml {
  return layout({
    title: 'Storage lost',
    current: 'setup',
    body: html`
      <h2>The wallet's storage is gone</h2>
      <p>This app held the wallet <code style="word-break:break-all">${npub}</code>, but its database is now empty. Android can remove an app's web storage when the phone runs low on space.</p>
      <p><strong>The funds are not gone.</strong> They belong to the key, not to this phone. Restore the latest file from the Backup tab, or run the key in any other bridge.</p>
      <p class="muted">A backup holds what existed when it was taken. Swaps still in progress after that can't be finished from it, and connections made since then need pairing again.</p>
      ${importError ? html`<p style="color:#c00"><strong>${importError}</strong></p>` : null}
      ${restoreForm()}
      <p class="muted">To start over with a new wallet instead, clear this app's storage in Android's settings. The app then forgets this wallet; only a backup or the key brings it back.</p>
    `,
  })
}

export function setupGeneratedView(args: { nsec: string }): RawHtml {
  return layout({
    title: 'Account created',
    current: 'setup',
    body: html`
      <p>A fresh Ark identity was created and saved. Back it up now — losing this nsec means losing access to any funds sent to its Ark address.</p>

      <h2>Your nsec</h2>
      <pre>${args.nsec}</pre>
      <p class="bad">Write it down now. No page shows it again on its own: the Backup tab shows it only when you ask and confirm, and downloads a copy of the whole database with the key inside. On a desktop, <code>bun run show-nsec</code> in the bridge directory prints it too.</p>
      <p class="muted">This key is also a full nostr identity. A good backup home is a nostr signer on your phone — <a href="https://github.com/greenart7c3/Amber">Amber</a> (Android) or Clave (iOS) — which stores it encrypted and lets you use the same identity across nostr apps later.</p>

      <p><a href="/">Continue to dashboard →</a></p>
    `,
  })
}

// Standalone version for the "wallet is still booting" interstitial after
// /setup POST returns — the wallet/Lightning/nostr bring-up is already done by
// the time the response renders, so this is mainly a tidy success page.
export function setupImportedView(): RawHtml {
  return layout({
    title: 'Account imported',
    current: 'setup',
    body: html`
      <p>Identity imported and the wallet is online.</p>
      <p><a href="/">Continue to dashboard →</a></p>
    `,
  })
}

// Used as a guard when ready-mode pages are hit while the user is still in
// setup. Just a friendly redirect target with a link, in case the browser
// arrives via "back" after revoking the account row manually.
export function setupRedirectNotice(): RawHtml {
  return layout({
    title: 'Setup required',
    current: 'setup',
    body: html`
      <p>No account is configured. <a href="/setup">Set up the bridge →</a></p>
    `,
  })
}
