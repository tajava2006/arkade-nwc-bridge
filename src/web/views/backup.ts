import { html, type RawHtml } from '../../lib/html'
import { BITCOIN_KEY_NOTES, NOSTR_KEY_NOTES, type BitcoinKey, type NostrKey } from '../../recovery'
import { layout } from './layout'

// The database is the wallet: the key, the connections, swap state, history
// and the exit vault. On the desktop it is a file the operator can copy; on
// Android it sits in the WebView's private storage, and this page is the only
// way out (APP_DESIGN.md §5.4).
export function backupView(args?: { error?: string }): RawHtml {
  return layout({
    title: 'Backup',
    current: 'backup',
    body: html`
      <h2>Back up this wallet</h2>
      <p>
        Downloads a complete copy of this bridge's database: your key (nsec), NWC
        connections, swap state, history and the exit vault.
        <strong>Anyone holding the file holds the wallet</strong> — keep it offline,
        and don't leave it in a downloads folder that syncs to a cloud.
      </p>
      <p>
        <strong>Run one bridge per key.</strong> Two bridges on the same key both answer
        NWC requests and race each other's refreshes. When you move the wallet, stop
        this bridge before you start the restored copy.
      </p>
      <p class="muted">
        The copy is taken while the bridge runs and is consistent at that instant. A
        swap that moves afterwards is not in it — download a fresh copy before you move.
      </p>
      <form method="post" action="/backup/download">
        <button type="submit">Download backup</button>
      </form>

      <h2 id="keys">Show the key</h2>
      <p>
        The key alone moves the wallet's coins to another Ark wallet or, after an exit,
        to an ordinary Bitcoin wallet. It does not carry connections, swaps in progress or
        the exit vault — the backup file above does.
      </p>
      ${args?.error ? html`<p style="color:#c00"><strong>${args.error}</strong></p>` : null}
      <form method="post" action="/backup/key">
        <label style="font-weight:normal">
          <input type="checkbox" name="confirm" />
          No one can see this screen, and I won't screenshot it.
        </label>
        <div class="setup-actions">
          <button type="submit" name="which" value="nostr">Show nsec</button>
          <button type="submit" name="which" value="bitcoin">Show as a Bitcoin key</button>
        </div>
      </form>
    `,
  })
}

// Served only as the answer to a confirmed POST, never cached: reloading or
// going back doesn't bring the key up again.
export function nostrKeyView(key: NostrKey): RawHtml {
  return keyPage('Your nsec', [
    ['npub', key.npub],
    ['nsec', key.nsec],
  ], NOSTR_KEY_NOTES)
}

export function bitcoinKeyView(key: BitcoinKey): RawHtml {
  return keyPage(
    'Your key as a Bitcoin key',
    [
      ['address', key.address],
      ['WIF', key.wif],
      ['descriptor', key.descriptor],
    ],
    BITCOIN_KEY_NOTES,
    html`<p>
      Everything the exit engine sweeps lands on this address. Import the descriptor into a
      descriptor wallet to spend it with no bridge at all.
    </p>`,
  )
}

function keyPage(title: string, rows: [string, string][], notes: readonly string[], intro?: RawHtml): RawHtml {
  return layout({
    title,
    current: 'backup',
    body: html`
      <h2>${title}</h2>
      ${intro ?? null}
      <dl>
        ${rows.map(
          ([label, value]) =>
            html`<dt>${label}</dt>
              <dd><code style="word-break:break-all;user-select:all">${value}</code></dd>`,
        )}
      </dl>
      <ul>
        ${notes.map((n) => html`<li>${n}</li>`)}
      </ul>
      <p><a href="/backup">Done</a></p>
    `,
  })
}
