import { html, type RawHtml } from '../../lib/html'
import { layout } from './layout'

// The database is the wallet: the key, the connections, swap state, history
// and the exit vault. On the desktop it is a file the operator can copy; on
// Android it sits in the WebView's private storage, and this page is the only
// way out (APP_DESIGN.md §5.4).
export function backupView(): RawHtml {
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
    `,
  })
}
