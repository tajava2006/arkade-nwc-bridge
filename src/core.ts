// The bridge as a library (APP_DESIGN.md §4.1): everything that decides lives
// behind createBridge, and a host only supplies the four kinds of glue C1
// allows — storage, ingress, lifecycle, OS hooks. The desktop host is
// src/index.ts; the Android host runs this same module in a WebView worker.
import './polyfills'
import { useWebSocketImplementation } from 'nostr-tools/pool'

import { installSseWatchdog } from './lib/sse_watchdog'
import { serverOverridesFrom, type Config, type ConfigOverrides, type ServerOverrides } from './config'
import {
  ARK_SERVER_URL,
  NWC_RELAYS_FALLBACK,
  OUTBOX_BOOTSTRAP_RELAYS,
  OUTBOX_FALLBACK_PUBKEY,
  OUTBOX_INITIAL_TIMEOUT_MS,
} from './defaults'
import { getPublicKey } from 'nostr-tools/pure'
import { initSchema, type Db } from './db'
import { loadAccount } from './account'
import { resolveServerSet, getServerRow, setServerRow } from './server_config'
import { EsploraProvider, OnchainWallet, RestArkProvider, SingleKey } from '@arkade-os/sdk'
import { initArkWallet } from './wallet'
import { startProofSync, type ProofSyncService } from './exit/sync_service'
import { startExitEngine, type ExitEngine } from './exit/engine'
import { startNostrService } from './nostr/service'
import { startOfferService, sendClinkAck, reconcileClinkAcks } from './clink/offers'
import { reconcileAtomicReceives } from './ln_receive'
import { reconcileAtomicSendRows } from './ln_ledger'
import type { LightningRails } from './ln_send'
import { sweepInterruptedWebSends } from './history'
import { makeBoardingEsplora, reconcileBoardingHistory } from './boarding_history'
import { autoRefreshPass } from './auto_refresh'
import { resumeAtomicSends } from './atomic/send'
import { startPushWs, derivePushWsUrl, type PushWs } from './atomic/push_ws'
import { normalizeRelayUrl, startOutboxWatcher } from './nostr/outbox'
import { BridgePool } from './nostr/pool'
import { createRelayGate } from './nostr/relay_gate'
import { startNotifier, type Notifier, type NotifyFn } from './nostr/notifier'
import { listActiveConnections, prunePersistedEvents } from './nostr/connections'
import { createWebApp, type AppStateRef, type SwrCaches } from './web/server'
import { arkswapdFeePercent, type SendData } from './send'
import { SseHub } from './lib/sse'
import { AsyncCache } from './lib/cache'
import {
  connectionRelayPayload,
  outboxPanelPayload,
} from './lib/relay_status'
import { renderBalanceFragment, renderExitReadinessFragment } from './web/views/dashboard'
import { renderInfraFragment } from './web/views/infra'
import { createInfraHealth, observeCalls } from './infra_health'
import { renderBreakdownFragment } from './web/views/send'
import { splitHotPocket } from './wallet_spend'

/** What a host hands the core. Nothing in it decides anything. */
export interface Platform {
  /** Resolved by the host from its overrides (configFrom). */
  config: Config
  /**
   * The host's override file as it reads right now (desktop: data/config.json,
   * re-read on every call, as before the split). Only the server pins are
   * taken from it after boot.
   */
  readOverrides(): ConfigOverrides
  /**
   * A fresh handle with the host's storage pragmas set (journal, sync — they
   * depend on the engine, APP_DESIGN.md §5.2). The schema is the core's:
   * createBridge runs initSchema on it.
   */
  openDb(): Db
  /**
   * A whole-file database image opened in memory (the /setup import). The
   * caller closes it. The image arrives already marked rollback-journal.
   */
  openImage(bytes: Uint8Array): Db
  /**
   * The npub the host recorded, outside the database, as the account this
   * storage held (Android: files/account.json; the desktop keeps none). Set
   * while the database has no account means the storage vanished underneath
   * — Android may evict a WebView's storage on low disk (APP_DESIGN.md §5.3)
   * — and setup then offers only a restore, never a fresh wallet.
   */
  knownAccount?: string | null
  /** The WebSocket class nostr-tools uses (desktop: PingableWebSocket). */
  WebSocket: typeof WebSocket
}

export interface Bridge {
  /** Every UI route, /events SSE included. */
  fetch(req: Request): Response | Promise<Response>
  /** Tear everything down. The host stops its ingress first and exits after. */
  stop(): Promise<void>
}

export async function createBridge(p: Platform): Promise<Bridge> {
  installSseWatchdog()
  const cfg = p.config
  const serverOverrides = (): ServerOverrides => serverOverridesFrom(p.readOverrides())

  const db = p.openDb()
  initSchema(db)
  const migrationCount = db
    .query<{ count: number }, []>('SELECT COUNT(*) as count FROM schema_migrations')
    .get()
  console.log(`  schema         v${migrationCount?.count ?? 0}`)

  // The Ark server comes from the fresh-start row, not the process cfg: it resolves
  // (config.json > bridge_server row > defaults) only after the DB is open, and
  // on a fresh install the row doesn't exist until /setup writes it — the
  // default shown then is exactly what /setup pre-fills. A config.json that
  // overrides a disagreeing row is warned inside resolveServerSet.
  const bootServer = resolveServerSet(db, serverOverrides())
  console.log(`  ark server     ${bootServer.arkServerUrl}`)
  console.log(`  arkswapd       ${bootServer.arkswapdUrl ?? 'none — Ark-only'}`)

  const appState: AppStateRef = { current: { mode: 'setup' } }
  const sseHub = new SseHub()

  // Ark server / arkswapd / chain data reachability, read off the calls the
  // bridge makes anyway (src/infra_health.ts) — the dashboard's services panel.
  const infra = createInfraHealth()
  infra.setEndpoint('chain', cfg.esploraUrls[0])
  infra.onChange((snap) => sseHub.broadcast('infra-status', { html: renderInfraFragment(snap).value }))

  // Single shared pool for the whole bridge. Outbox watcher uses it for
  // bootstrap subs + outbox-relay ensureRelay; nostr service uses it
  // for per-connection NWC subs. listConnectionStatus from this pool is
  // the single source of truth — the outbox panel and connection rows
  // can't disagree on a relay's state because they're reading the same
  // socket.
  //
  // enableReconnect stays OFF. nostr-tools' internal reconnect loop and
  // our own recovery both call relay.connect(); when an attempt made
  // through the pool fails while the internal loop is mid-backoff, the
  // pool forgets the relay object but the object keeps reconnecting on
  // its own — and the next ensureRelay builds a second one. Every outage
  // leaked one live socket that way (reproduced: 3 outages → 4 sockets
  // to one relay). With it off a dropped socket closes its subs and
  // leaves the pool, and there is exactly one way back: persistent_sub
  // re-issues the REQ, and whether that may open a socket is decided by
  // the relay gate (exponential backoff per relay — relay_gate.ts).
  // enablePing keeps healthy sockets from going stale behind NAT/idle
  // timeouts. On the desktop the host's PingableWebSocket makes that a real
  // ping/pong instead of nostr-tools' dummy-REQ fallback, which kills the
  // socket of any relay that is slow to (or never does) answer a REQ with
  // EOSE — ping_ws.ts. A browser WebSocket has no ping, so the Android worker
  // gets the fallback (APP_DESIGN.md §7.2, D-WS).
  useWebSocketImplementation(p.WebSocket)
  const pool = new BridgePool({ enablePing: true })
  const relayGate = createRelayGate({ pool })
  pool.allowConnectingToRelay = (url) => relayGate.allow(url)
  // Re-pointed below once the UI dispatch exists; until then the gate
  // still has to hear about the outbox watcher's boot-time attempts.
  pool.onRelayConnectionSuccess = (url) => relayGate.succeeded(url)
  pool.onRelayConnectionFailure = (url) => relayGate.failed(url)

  // Resolve the outbox before the wallet/nostr bring-up so the
  // resolved relay list is available the first time the operator
  // opens /connections/new. Watcher keeps running afterward; later
  // 10002 updates change new-connection defaults but don't touch
  // existing connections.
  // data/config.json `nostrRelays` (private relay / regtest) replaces both
  // public lists, so the bridge opens no relay outside it.
  const bootstrapRelays = cfg.nostrRelays ?? OUTBOX_BOOTSTRAP_RELAYS
  if (cfg.nostrRelays) console.log(`  relays         config.json only: ${cfg.nostrRelays.join(', ')}`)
  const outbox = await startOutboxWatcher({
    pool,
    connect: (url) => relayGate.ensure(url),
    fallbackPubkey: OUTBOX_FALLBACK_PUBKEY,
    bootstrapRelays,
    fallback: cfg.nostrRelays ?? NWC_RELAYS_FALLBACK,
    initialTimeoutMs: OUTBOX_INITIAL_TIMEOUT_MS,
  })
  console.log(
    `  outbox         ${outbox.isResolved() ? 'resolved' : 'unresolved (using fallback)'} — ${outbox.getOutboxRelays().length} relays`,
  )

  // Pool-level callbacks are single fields, not events; index.ts is the
  // one place that listens, then fans out to the subsystems' SSE
  // broadcasts. Both up- and down-edge fire the same dispatch. Wired
  // *after* startOutboxWatcher so the closure can safely reference
  // `outbox` — the watcher's own ensureRelay calls during startup fire
  // these callbacks before `outbox` is initialized, and that would TDZ
  // otherwise.
  const broadcastOutboxPanel = (): void => {
    sseHub.broadcast(
      'outbox-update',
      outboxPanelPayload({
        bootstrap: outbox.getBootstrapRelayStatus(),
        outbox: outbox.getOutboxRelayStatus(),
        outboxSource: outbox.getOutboxSource(),
      }),
    )
  }
  const dispatchRelayChange = (url: string): void => {
    // Outbox/bootstrap panels read the same URL set we just touched —
    // re-render unconditionally rather than figure out membership.
    // Cost is a few KB of HTML, gain is no missed updates.
    broadcastOutboxPanel()
    // Per-connection rows: fan out to every active connection that
    // lists this URL. Off-app connections (revoked, never created)
    // are filtered out by listActiveConnections.
    for (const conn of listActiveConnections(db)) {
      if (!conn.relays.includes(url)) continue
      sseHub.broadcast(
        'connection-update',
        connectionRelayPayload(conn.id, snapshotConnectionRelays(pool, conn.relays)),
      )
    }
  }
  pool.onRelayConnectionSuccess = (url) => {
    relayGate.succeeded(url)
    dispatchRelayChange(url)
  }
  pool.onRelayConnectionFailure = (url) => {
    relayGate.failed(url)
    dispatchRelayChange(url)
  }
  outbox.onOutboxChange(() => broadcastOutboxPanel())

  // Watchdog: every few seconds, make sure there is a socket to every
  // URL the bridge currently cares about. Relays with a live sub come
  // back through persistent_sub on their own; this covers the ones we
  // only show status for (or only publish to), and pushes the status
  // edge to the UI since a bare ensureRelay fires no pool callback.
  // Goes through the gate, so a relay that keeps refusing us is asked
  // on its backoff schedule, not every tick.
  const RELAY_WATCHDOG_INTERVAL_MS = 5000
  const knownRelayUrls = (): Set<string> => {
    const urls = new Set<string>()
    for (const url of bootstrapRelays) urls.add(normalizeRelayUrl(url))
    for (const url of outbox.getOutboxRelays()) urls.add(url)
    for (const conn of listActiveConnections(db)) {
      for (const url of conn.relays) urls.add(url)
    }
    return urls
  }
  const watchdog = setInterval(() => {
    const live = pool.listConnectionStatus()
    for (const url of knownRelayUrls()) {
      if (live.get(url) === true) continue
      void relayGate.ensure(url).then((connected) => {
        if (connected) dispatchRelayChange(url)
      })
    }
  }, RELAY_WATCHDOG_INTERVAL_MS)

  // Receive-side reconciler interval (CLINK acks + NWC sub-dust invoice rows)
  // — assigned once bootReady runs (needs the account key). Cleared on
  // shutdown.
  let receiveReconcilerInterval: ReturnType<typeof setInterval> | undefined
  // Onchain-deposit history watcher (src/boarding_history.ts) — recording
  // only; the SDK's own VtxoManager does the actual boarding auto-settle.
  let boardingHistoryInterval: ReturnType<typeof setInterval> | undefined
  // Consolidate-all auto-refresh (src/auto_refresh.ts) — assigned in bootReady.
  let autoRefreshInterval: ReturnType<typeof setInterval> | undefined
  let pushWs: PushWs | undefined

  // Exit-proof mirroring — assigned in bootReady, torn down on shutdown.
  let proofSync: ProofSyncService | undefined
  let stopIncomingFunds: (() => void) | undefined

  // Degraded-mode boot retry — armed by bootReadyOrDegrade, cleared on shutdown.
  let bootRetryTimer: ReturnType<typeof setTimeout> | undefined

  // Unilateral-exit engine — created once on the first boot attempt (ready
  // OR degraded: it only needs sqlite + the nsec + esplora, never the ASP)
  // and reused across mode flips. resume() re-drives ops interrupted by the
  // restart.
  let exitEngine: ExitEngine | undefined
  const ensureExitEngine = (privateKey: Uint8Array): ExitEngine => {
    if (!exitEngine) {
      exitEngine = startExitEngine({
        db,
        identity: SingleKey.fromPrivateKey(privateKey),
        network: cfg.network,
        esploraUrls: cfg.esploraUrls,
        log: (msg) => console.log(msg),
      })
      // Push per-op progress to any open /exit or detail page. The stepper's
      // per-tx onchain status needs esplora reads, too heavy to recompute on
      // every step — so we send just the outpoint key and the client reloads
      // (same coarse strategy as mode-change; the detail page isn't kept open
      // constantly). A single successful op also nudges exit-readiness.
      exitEngine.onUpdate((u) => {
        sseHub.broadcast('exit-op', { key: `${u.txid}:${u.vout}`, state: u.op?.state ?? null })
      })
      exitEngine.resume()
    }
    return exitEngine
  }

  // Operational self-DM notifier (nostr/notifier.ts). Like the exit engine,
  // created on the first boot attempt (ready OR degraded — pool + nsec are
  // enough) and reused across mode flips: the thing that reports a failed
  // bring-up must not be torn down by that failure. Subsystems get the
  // stable `notify` forwarder, never the instance — so consumers built in
  // setup mode (before any account exists) hold a valid no-op.
  let notifier: Notifier | undefined
  const notify: NotifyFn = (kind, build) => notifier?.notify(kind, build)
  const ensureNotifier = (privateKey: Uint8Array): void => {
    if (!notifier) {
      notifier = startNotifier({
        pool,
        secretKey: privateKey,
        dmRelays: () => outbox.getDmRelays(),
      })
    }
  }

  // Bound the processed_events replay-backstop table: rows past the redelivery
  // window can't be replayed, so drop anything older than the TTL. Runs at boot
  // (clears pre-existing bloat) + periodically. Only needs `db`, so it lives out
  // here rather than in bootReady.
  const PROCESSED_EVENT_TTL_SEC = 3600
  prunePersistedEvents(db, PROCESSED_EVENT_TTL_SEC)
  const eventPrune = setInterval(
    () => {
      const n = prunePersistedEvents(db, PROCESSED_EVENT_TTL_SEC)
      if (n > 0) console.log(`pruned ${n} processed_events row(s)`)
    },
    10 * 60 * 1000,
  )

  // Lift the wallet/Lightning/nostr bring-up into a function so it can run
  // either at boot (if an account row exists) or post-setup from the web
  // handler (after the user submits /setup). Same path either way; mutates
  // appState in place so the web server's open closures see the new mode.
  const bootReady = async (privateKey: Uint8Array): Promise<void> => {
    // The Ark server + arkswapd for THIS bring-up come from the fresh-start row,
    // resolved here (not at process start): the row doesn't exist until /setup
    // writes it, and this runs on both boot paths. Precedence config.json > row >
    // defaults (src/server_config.ts). network/esplora/http stay from the process cfg.
    const server = resolveServerSet(db, serverOverrides())
    const bootCfg = { ...cfg, arkServerUrl: server.arkServerUrl }

    // The account key is the bridge's own nostr identity (noffer pubkey,
    // NWC service pubkey). Make it the primary outbox target so relay
    // discovery follows the same key everything else is published under;
    // until it has its own 10002, the watcher stays on the operator's.
    // Idempotent for the same key, so safe on both boot paths.
    outbox.setPrimaryPubkey(getPublicKey(privateKey))

    ensureExitEngine(privateKey)
    ensureNotifier(privateKey)

    // Unwind stack for a partially-built bring-up. bootReady used to be
    // crash-on-failure (process exit), so a half-created wallet could never
    // leak; with the degraded-mode retry loop below, every failed attempt
    // that got past initArkWallet would otherwise stack another VtxoManager
    // poll + SSE watcher per minute.
    const undo: Array<() => Promise<unknown> | unknown> = []
    try {

      infra.setEndpoint('ark', bootCfg.arkServerUrl)
      infra.setEndpoint('lightning', server.arkswapdUrl)
      if (!server.arkswapdUrl) infra.set('lightning', 'off')
      const { identity, wallet, address, intentTap, boardingReads } = await initArkWallet(bootCfg, privateKey, {
        observe: (key, ok, err) => infra.observe(key, ok, err),
      })
      console.log(`  ark address    ${address}`)
      undo.push(() => wallet.dispose())

      const balance = await wallet.getBalance()
      console.log(
        `  balance        total=${balance.total} available=${balance.available} settled=${balance.settled} boarding=${balance.boarding.total}`,
      )

      // Second provider for ArkInfo reads (/send's dust + intent-fee programs).
      // Stateless REST; the wallet keeps its own internal one for signing.
      const arkProvider = new RestArkProvider(bootCfg.arkServerUrl)
      observeCalls(arkProvider, (ok, err) => infra.observe('ark', ok, err))

      // Lightning: arkswapd, every amount both ways (D11), paired with the Ark
      // server (src/server_config.ts). None → Ark-only: NWC LN methods refuse
      // rather than reach anything else.
      let lightning: LightningRails | undefined
      if (server.arkswapdUrl) {
        lightning = { arkswapdUrl: server.arkswapdUrl }
        console.log(`  lightning      arkswapd ${server.arkswapdUrl}`)
      } else {
        console.log('  lightning      not configured — Ark-only')
      }

      const nostr = await startNostrService({
        cfg: bootCfg,
        db,
        wallet,
        lightning,
        pool,
        notify,
        onClientRequest: (conn) =>
          sseHub.broadcast('connection-seen', { connectionId: conn.id }),
      })
      undo.push(() => nostr.stop())

      // CLINK Offers: serve the static noffer receive code under the account
      // key (same key as the Ark wallet). Minted from the current outbox relay
      // and persisted; on boot it listens on the relay frozen into the stored
      // code (see clink/offers.ts). Operator regenerates by hand if it dies.
      const offers = startOfferService({ pool, db, secretKey: privateKey, outbox, wallet, arkswapdUrl: lightning?.arkswapdUrl, arkServerUrl: bootCfg.arkServerUrl })
      console.log(`  noffer         ${offers.snapshot().noffer}`)
      undo.push(() => offers.stop())

      // Restart-safe atomic reconcile, boot + every 30s: drive every receive
      // (claim + settle) and flip its NWC row, publish pending CLINK receipts,
      // resume interrupted sub-dust sends and settle their NWC rows (M1). The
      // receives have no settlement event of their own, so this poll (and the
      // arkswapd push pokes) is the only thing that ever flips them.
      const ackDeps = { pool, db, secretKey: privateKey, notify }
      // Atomic swaps (every receive, sub-dust sends) live on arkswapd; without
      // a configured Lightning block there is nothing to drive them against.
      const arkswapdUrl = lightning?.arkswapdUrl
      // A swap that has to go on chain (PROTOCOL.md: R1/R5 receives, S4 sends)
      // is unrolled and swept by the same exit engine as any vault vtxo.
      const startExit = (txid: string, vout: number): void => ensureExitEngine(privateKey).startExit(txid, vout)
      const atomicDeps = arkswapdUrl
        ? { wallet, arkServerUrl: bootCfg.arkServerUrl, db, arkswapdUrl, esploraUrl: bootCfg.esploraUrls[0], notify, startExit }
        : undefined
      const runReconcilePasses = async (): Promise<void> => {
        const acks = reconcileClinkAcks(ackDeps).catch((err) => console.error('clink: ack reconcile failed:', err))
        // (M1) Crash-window reconcile for interrupted sub-dust sends.
        const incoming = Promise.resolve()
          .then(() => reconcileAtomicSendRows(db))
          .catch((err) => console.error('ln: atomic send row reconcile failed:', err))
        const receives = (arkswapdUrl
          ? reconcileAtomicReceives({ wallet, arkswapdUrl, arkServerUrl: bootCfg.arkServerUrl, db, notify, startExit })
          : Promise.resolve([] as string[]))
          .then((settledHashes) => {
            // Ack same-pass settles immediately — otherwise the CLINK receipt
            // (+9735) waits for the NEXT reconcile tick, because the ack pass
            // above was dispatched before this one settled the swap.
            for (const hash of settledHashes) {
              void sendClinkAck(ackDeps, hash).catch((err) =>
                console.error('clink: inline ack failed:', err),
              )
            }
          })
          .catch((err) =>
            console.error('nwc: atomic sub-dust receive reconcile failed:', err),
          )
        // Send-side resume (§3.4 classifyResume): failed-but-pre-T rows are
        // unwound through the cancel leaf, post-T rows are refunded (the
        // T-refund executor), crash-orphaned rows reconcile against arkswapd
        // status. Blocktime lag counts as waiting — the next tick retries.
        const sends = (atomicDeps ? resumeAtomicSends(atomicDeps) : Promise.resolve(undefined))
          .then((r) => {
            if (!r) return
            if (
              r.refunded.length ||
              r.cancelled.length ||
              r.unfunded.length ||
              r.claimed.length ||
              r.refundWait.length ||
              r.failed.length
            ) {
              console.log(
                `atomic send resume: refunded=${r.refunded.length} cancelled=${r.cancelled.length} ` +
                  `unfunded=${r.unfunded.length} claimed=${r.claimed.length} ` +
                  `refund_wait=${r.refundWait.length} waiting=${r.waiting} failed=${r.failed.length}`,
              )
              for (const f of r.failed) console.error(`atomic send resume ${f.id}:`, f.error)
            }
          })
          .catch((err) => console.error('atomic send resume failed:', err))
        await Promise.allSettled([acks, incoming, receives, sends])
      }
      // Single-flight with a trailing rerun: ws pokes can land mid-pass (or in
      // bursts — funded then settled seconds apart), and two concurrent
      // driveAtomicReceive calls on one swap would race the claim spend. The
      // three passes still run concurrently WITHIN an invocation, same as
      // before; only invocations serialize.
      let reconcileRunning = false
      let reconcileQueued = false
      const reconcileReceives = (): void => {
        if (reconcileRunning) {
          reconcileQueued = true
          return
        }
        reconcileRunning = true
        void runReconcilePasses().finally(() => {
          reconcileRunning = false
          if (reconcileQueued) {
            reconcileQueued = false
            reconcileReceives()
          }
        })
      }
      reconcileReceives()
      receiveReconcilerInterval = setInterval(reconcileReceives, 30_000)

      // Onchain-deposit watcher: record boarding deposits into the unified
      // history (pending on arrival, settled once the outpoint leaves the
      // boarding set). Own interval, NOT a reconcileReceives pass — that one
      // is poked by the arkswapd ws for settle latency, and a slow
      // esplora read in its single-flight would delay those pokes. 60s
      // matches the VtxoManager poll that does the actual auto-settle.
      // History rows already terminal: web LN sends interrupted by the last
      // shutdown get closed out first (their swap outcome lives on /swaps).
      const sweptWebSends = sweepInterruptedWebSends(db)
      if (sweptWebSends > 0) {
        console.log(`history: closed ${sweptWebSends} web LN send(s) interrupted by restart`)
      }
      const boardingEsplora = makeBoardingEsplora(bootCfg.esploraUrls[0]!)
      let boardingPassRunning = false
      // Once per outage: the services panel shows it, and a stack a minute is noise.
      let boardingPassFailing = false
      const runBoardingPass = (): void => {
        if (boardingPassRunning) return
        boardingPassRunning = true
        void reconcileBoardingHistory({
          db,
          // Strict: a lenient [] would read as every deposit gone.
          getBoardingUtxos: () => boardingReads.strict(),
          esplora: boardingEsplora,
          notify,
          log: (msg) => console.log(msg),
        })
          .then(() => {
            if (boardingPassFailing) console.log('boarding history: passes run again')
            boardingPassFailing = false
          })
          .catch((err) => {
            if (!boardingPassFailing) {
              console.warn(
                `boarding history pass failed (quiet until one succeeds): ${err instanceof Error ? err.message : err}`,
              )
            }
            boardingPassFailing = true
          })
          .finally(() => {
            boardingPassRunning = false
          })
      }
      runBoardingPass()
      boardingHistoryInterval = setInterval(runBoardingPass, 60_000)

      // Push channel: arkswapd emits atomic swap transitions on its
      // swap.update ws — a poke re-runs the same reconcile passes immediately,
      // collapsing the 30s poll latency. Pure accelerator; a dead endpoint
      // degrades to the interval above.
      if (arkswapdUrl) {
        pushWs = startPushWs({
          url: derivePushWsUrl(arkswapdUrl),
          db,
          onPoke: reconcileReceives,
          // Always open with a ping every 30 s: arkswapd's reachability.
          onState: (up) => infra.observe('lightning', up),
          log: (msg) => console.log(msg),
        })
      }

      // SWR caches for the slow ark-side reads. minIntervalMs keeps
      // back-to-back page visits from hammering the upstream — opening
      // dashboard, send, dashboard within a few seconds only refetches
      // once each. Listeners fan out fresh values over SSE so any open
      // browser tab updates in place.
      const caches: SwrCaches = {
        balance: new AsyncCache({
          label: 'balance',
          fetcher: () => wallet.getBalance(),
          minIntervalMs: 2000,
        }),
        // /send's breakdown needs ArkInfo (dust + fee programs) and the full
        // VTXO set together — fetched in parallel so the page renders from a
        // snapshot instead of blocking on sequential round-trips. The set
        // churns, but we push the whole table fragment over SSE (no diffing).
        // The LN fee rule rides along for the drain hint only; arkswapd being
        // down must not take the breakdown with it.
        sendData: new AsyncCache<SendData>({
          label: 'send-data',
          fetcher: async () => {
            const [arkInfo, vtxos, lnFeePercent] = await Promise.all([
              arkProvider.getInfo(),
              wallet.getVtxos({ withRecoverable: true }),
              arkswapdUrl ? arkswapdFeePercent(arkswapdUrl).catch(() => null) : null,
            ])
            return { arkInfo, vtxos, lnFeePercent }
          },
          minIntervalMs: 2000,
        }),
      }
      caches.balance.onUpdate(({ value }) => {
        sseHub.broadcast('balance-status', { html: renderBalanceFragment(value).value })
      })
      caches.sendData.onUpdate(({ value }) => {
        sseHub.broadcast('send-breakdown', { html: renderBreakdownFragment(value).value })
      })
      // Seed the balance cache with the snapshot we already fetched above
      // so the first dashboard visit doesn't pay the round-trip again.
      caches.balance.seed(balance)

      // Consolidate-all auto-refresh: once any dust+ VTXO is within the
      // 4d window of expiry, run the manual button's wallet.settle() —
      // everything folds into one fresh VTXO (auto_refresh.ts has the
      // policy rationale). The SDK's 1h partial renew stays on as the
      // backstop if this keeps failing. A settle rides a settlement round
      // (minutes) — the running flag stops overlapping passes; a failure
      // backs off 30 min so a deferred/rejected intent isn't hammered
      // every tick; a SUCCESS goes quiet for 12h as the rebirth-loop
      // guard: in a sane config the next legit trigger is weeks away, but
      // if the tree expiry is ever ≤ the window (e.g. a short-expiry test
      // seed), every fresh VTXO is born "expiring" and without this the
      // loop would fold a round per pass. 12h bounds that to 2/day and
      // still re-catches a >50-VTXO multi-batch leftover with days of
      // margin to spare.
      let autoRefreshRunning = false
      let autoRefreshQuietUntil = 0
      const runAutoRefreshPass = (): void => {
        if (autoRefreshRunning || Date.now() < autoRefreshQuietUntil) return
        autoRefreshRunning = true
        void autoRefreshPass({
          getVtxos: () => wallet.getVtxos({ withRecoverable: true }),
          getDust: () => arkProvider.getInfo().then((info) => info.dust),
          // Consolidate-all folds everything into ONE vtxo; the split then
          // carves the wear pocket back out so the cold remainder stops being
          // chained by every small send (wallet_spend.ts). Inside `settle` on
          // purpose — it must land before onSettled refreshes the caches, and
          // before the 12h quiet window makes the next chance a day away.
          settle: async () => {
            const txid = await wallet.settle()
            try {
              await splitHotPocket({ wallet, db, arkInfo: await arkProvider.getInfo() })
            } catch (err) {
              // A consolidated wallet with no pocket is still perfectly good —
              // the next refresh retries, and selection degrades to "spend the
              // one coin", i.e. exactly the old behaviour.
              console.warn('auto-refresh: hot pocket split failed (wallet is consolidated):', err)
            }
            return txid
          },
          onSettled: () => {
            void caches.balance.refresh()
            void caches.sendData.refresh()
          },
          log: (msg) => console.log(msg),
        })
          .then((outcome) => {
            if (outcome === 'failed') autoRefreshQuietUntil = Date.now() + 30 * 60_000
            if (outcome === 'refreshed') autoRefreshQuietUntil = Date.now() + 12 * 3_600_000
          })
          .finally(() => {
            autoRefreshRunning = false
          })
      }
      runAutoRefreshPass()
      autoRefreshInterval = setInterval(runAutoRefreshPass, 10 * 60_000)

      // Exit-proof mirroring (docs/archive/EXIT_PLAN.md #04/#05): keep the vault able to
      // unilaterally exit every live vtxo after the ASP dies. Triggers: a
      // boot reconcile now, the wallet's funds subscription (fires for
      // incoming AND outgoing activity), and the service's own slow poll as
      // the missed-event safety net. Gap/failure retry lives in the service.
      const proofSyncSvc = startProofSync({
        db,
        indexer: wallet.indexerProvider,
        listVtxos: () => wallet.getVtxos({ withRecoverable: true }),
        // evidence-gated GC verifies spend signatures against OUR key before
        // believing a disappearance (src/exit/evidence.ts)
        xOnlyPubkey: await identity.xOnlyPublicKey(),
        log: (msg) => console.log(msg),
        alert: notify,
      })
      proofSync = proofSyncSvc
      proofSyncSvc.onUpdate((snap) => {
        sseHub.broadcast('exit-readiness', { html: renderExitReadinessFragment(snap).value })
      })
      proofSyncSvc.trigger('boot')
      try {
        stopIncomingFunds = await wallet.notifyIncomingFunds(() =>
          proofSyncSvc.trigger('funds-activity'),
        )
      } catch (err) {
        // best-effort: the reconcile poll still converges without the push
        console.warn(
          `exit-sync: funds subscription failed (poll still covers): ${err instanceof Error ? err.message : err}`,
        )
      }

      // Boarding receive handle (deterministic for our SingleKey). Plus a boot
      // prefetch of ArkInfo + VTXOs: seeds the /send breakdown cache (so the
      // first /send visit is instant) and gives the dashboard the onboarding
      // intent-fee program. Best-effort — on failure both lazy-load on first use.
      const boardingAddress = await wallet.getBoardingAddress()
      let onboardingFeeProgram: string | undefined
      try {
        const [arkInfo, vtxos] = await Promise.all([
          arkProvider.getInfo(),
          wallet.getVtxos({ withRecoverable: true }),
        ])
        // CEL program for the onchain-input intent fee (onboarding); flat
        // configs look like "1000.0", rendered best-effort on the dashboard.
        onboardingFeeProgram = arkInfo.fees?.intentFee?.onchainInput
        caches.sendData.seed({ arkInfo, vtxos, lnFeePercent: null })
      } catch (err) {
        console.warn(
          `boot: send-data prefetch failed (onboarding fee + /send breakdown lazy-load): ${err instanceof Error ? err.message : err}`,
        )
      }

      appState.current = {
        mode: 'ready',
        // the Ark server this ready session is bound to — /send and
        // /swaps/refund read it, since cfg no longer carries the runtime URL
        arkServerUrl: bootCfg.arkServerUrl,
        wallet,
        intentTap,
        lightning,
        nostr,
        offers,
        caches,
        pool,
        arkAddress: address,
        boardingAddress,
        onboardingFeeProgram,
        arkProvider,
        proofSync: proofSyncSvc,
        exitEngine: ensureExitEngine(privateKey),
      }
      console.log('ready — waiting for NWC requests')
    } catch (err) {
      proofSync?.stop()
      proofSync = undefined
      stopIncomingFunds?.()
      stopIncomingFunds = undefined
      if (receiveReconcilerInterval) {
        clearInterval(receiveReconcilerInterval)
        receiveReconcilerInterval = undefined
      }
      if (boardingHistoryInterval) {
        clearInterval(boardingHistoryInterval)
        boardingHistoryInterval = undefined
      }
      if (autoRefreshInterval) {
        clearInterval(autoRefreshInterval)
        autoRefreshInterval = undefined
      }
      pushWs?.stop()
      pushWs = undefined
      for (const step of undo.reverse()) {
        try {
          await step()
        } catch {
          // best-effort unwind — the retry loop is about to rebuild anyway
        }
      }
      throw err
    }
  }

  // Boot-path wrapper (docs/archive/EXIT_PLAN.md #07): the ASP being down must not
  // keep the bridge from starting — that is exactly when the operator needs
  // the exit tab. Any bootReady failure lands in mode:'degraded' (vault +
  // esplora + nsec-derived onchain wallet still work, no ASP required) and
  // a 60s loop keeps re-attempting the full bring-up; success promotes to
  // ready in place and tells open tabs to reload. Whole-or-nothing on
  // purpose: partial-ready (e.g. wallet up, a dependency down) would fork the
  // AppState into per-subsystem availability flags for a rare, transient
  // state the retry loop already heals.
  const BOOT_RETRY_MS = 60_000
  let bootAttempts = 0
  const bootReadyOrDegrade = async (privateKey: Uint8Array): Promise<void> => {
    try {
      await bootReady(privateKey)
      if (bootAttempts > 0) {
        const attempts = bootAttempts
        console.log(`boot: recovered after ${attempts} failed attempt(s) — ready`)
        sseHub.broadcast('mode-change', { mode: 'ready' })
        notify('health-boot', () => `health: recovered to ready after ${attempts} failed attempt(s)`)
      }
      bootAttempts = 0
    } catch (err) {
      bootAttempts++
      const msg = err instanceof Error ? err.message : String(err)
      console.error(
        `boot: degraded — ${msg} (attempt ${bootAttempts}, retrying in ${BOOT_RETRY_MS / 1000}s)`,
      )
      infra.set('ark', 'down', msg)
      if (appState.current.mode !== 'degraded') {
        // No network here: OnchainWallet.create only derives the P2TR from
        // the nsec key; the provider stays lazy until something reads it.
        const identity = SingleKey.fromPrivateKey(privateKey)
        const onchain = await OnchainWallet.create(
          identity,
          cfg.network,
          new EsploraProvider(cfg.esploraUrls[0]),
        )
        appState.current = {
          mode: 'degraded',
          error: msg,
          since: Math.floor(Date.now() / 1000),
          attempts: bootAttempts,
          onchainAddress: onchain.address,
          exitEngine: ensureExitEngine(privateKey),
        }
        sseHub.broadcast('mode-change', { mode: 'degraded' })
        // Once per transition — the retry loop's else branch below only
        // updates error/attempts, so a long outage doesn't re-DM every 60s.
        notify('health-boot', () => `health: boot degraded — ${msg} (retrying every 60s)`)
      } else {
        appState.current = { ...appState.current, error: msg, attempts: bootAttempts }
      }
      bootRetryTimer = setTimeout(() => void bootReadyOrDegrade(privateKey), BOOT_RETRY_MS)
    }
  }

  // An account that already exists: at boot, and after a /setup import. Never
  // throws — an unreachable server degrades, and the retry loop takes over.
  const startAccount = async (privateKey: Uint8Array): Promise<void> => {
    // Grandfather a pre-v4 DB: it has an account but no fresh-start row. Freeze
    // its current server into the row now so a later defaults.ts change can't
    // silently repoint an existing wallet. Skip when data/config.json pins the
    // URLs — that override is the source there and wins over the row anyway.
    const override = serverOverrides()
    if (!getServerRow(db) && !override.arkServerUrl) {
      setServerRow(db, { arkServerUrl: ARK_SERVER_URL })
      console.log('  server         backfilled fresh-start row from defaults (grandfathered DB)')
    }
    // Before the boot attempt, not inside it — the first degraded
    // down-edge must already have a notifier to report through.
    ensureNotifier(privateKey)
    await bootReadyOrDegrade(privateKey)
  }

  const account = loadAccount(db)
  const lostAccount = !account && p.knownAccount ? p.knownAccount : undefined
  if (account) {
    await startAccount(account.privateKey)
  } else if (lostAccount) {
    console.error(
      `  account        STORAGE LOST — the host recorded ${lostAccount}, the database holds none; /setup offers only a restore`,
    )
  } else {
    console.log('  account        none — open /setup to create or import one')
  }

  const web = createWebApp({
    cfg,
    db,
    state: appState,
    sseHub,
    outbox,
    bootReady,
    startAccount,
    openImage: (bytes) => p.openImage(bytes),
    lostAccount,
    notify,
    serverOverrides,
    infra,
  })

  const stop = async (): Promise<void> => {
    clearInterval(watchdog)
    clearInterval(eventPrune)
    if (receiveReconcilerInterval) clearInterval(receiveReconcilerInterval)
    if (boardingHistoryInterval) clearInterval(boardingHistoryInterval)
    if (autoRefreshInterval) clearInterval(autoRefreshInterval)
    pushWs?.stop()
    proofSync?.stop()
    stopIncomingFunds?.()
    if (bootRetryTimer) clearTimeout(bootRetryTimer)
    exitEngine?.stop()
    sseHub.closeAll()
    // Clears the queue without awaiting in-flight publishes — teardown
    // must not wait on relays; the pool below closes them anyway.
    notifier?.stop()
    if (appState.current.mode === 'ready') {
      appState.current.offers.stop()
      await appState.current.nostr.stop()
      // Wallet.dispose tears down the VtxoManager poll loop, ContractWatcher's
      // SSE subscription, and ArkProvider's settlement-event stream so the
      // Ark server sees a clean disconnect rather than a half-open socket.
      await appState.current.wallet.dispose()
    }
    await outbox.stop()
    // Close every relay the shared pool ever touched, in one shot.
    pool.close([...pool.listConnectionStatus().keys()])
    db.close()
  }

  return { fetch: web.fetch, stop }
}

function snapshotConnectionRelays(
  pool: BridgePool,
  urls: readonly string[],
): { url: string; connected: boolean }[] {
  const live = pool.listConnectionStatus()
  return urls.map((url) => ({ url, connected: live.get(url) === true }))
}
