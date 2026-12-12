import { asRollbackJournal, type Db } from '../db'
import type { Wallet, WalletBalance, RestArkProvider } from '@arkade-os/sdk'
import { decodeInvoice } from '../lib/bolt11'

import type { Config } from '../config'
import type { ServerOverrides } from '../config'
import { createRouter, defineRoutes, seeOther, type HttpMethod } from './router'
import { ARK_SERVER_URL, ARKSWAPD_URL, EXIT_QUARANTINE_DM_GRACE_MS, type Network } from '../defaults'
import {
  setServerRow,
  clearServerRow,
  effectiveServerSet,
  validateServerSet,
  type ServerSet,
  type ValidateResult,
  getServerRow,
} from '../server_config'
import { copyImage, ImportError, looksLikeSqlite, prepareImage } from '../import'
import { sendLightning, type LightningRails } from '../ln_send'
import {
  claimWebLnSend,
  failWebLn,
  listHistoryPage,
  parseHistoryCursor,
  recordArkSend,
  recordOffboard,
  settleWebLn,
  syncHistoryFromSources,
} from '../history'
import { historyView } from './views/history'
import { createAccount, generatePrivateKey, loadAccount, parseNsecInput } from '../account'
import { getPublicKey } from 'nostr-tools/pure'
import { hexToBytes } from 'nostr-tools/utils'
import { nip19 } from 'nostr-tools'
import type { SimplePool } from 'nostr-tools/pool'
import { cycleSpentMsat, parseBudgetRenewal, type BudgetRenewal } from '../lib/budget'
import { html, htmlResponse } from '../lib/html'
import {
  createConnection,
  findConnectionById,
  listAllConnections,
  revokeConnection,
} from '../nostr/connections'
import type { NostrService } from '../nostr/service'
import type { OfferService } from '../clink/offers'
import type { ProofSyncService } from '../exit/sync_service'
import type { ExitEngine } from '../exit/engine'
import { estimateExit } from '../exit/estimate'
import {
  gcOrphanProofs,
  getVaultVtxo,
  isVtxoExitReady,
  listVaultVtxos,
  removeVtxo,
} from '../exit/vault'
import { getExitOp } from '../exit/ops'
import { exitFinalError, exitView, type ExitRow } from './views/exit'
import {
  exitActionError,
  exitDetailView,
  exitSweepError,
  stepLine,
  sweepStatusLine,
} from './views/exit_detail'
import { buildExitStepper, probeExitStep } from '../exit/stepper'
import { nofferDecode, OfferPriceType } from '../clink/nip19_offer'
import { requestNofferInvoice, clinkErrorMessage } from '../clink/send'
import type { OutboxWatcher } from '../nostr/outbox'
import type { NotifyFn } from '../nostr/notifier'
import type { SseHub } from '../lib/sse'
import type { AsyncCache } from '../lib/cache'
import {
  connectionRelayPayload,
  outboxPanelPayload,
  type RelayStatus,
} from '../lib/relay_status'
import type { TransactionRow } from '../lib/transaction'
import { dashboardView } from './views/dashboard'
import type { InfraHealth } from '../infra_health'
import { connectionsListView } from './views/connections'
import { newConnectionForm, newConnectionResultView } from './views/new_connection'
import { connectionDetailView } from './views/connection_detail'
import { setupGeneratedView, setupView, type ServerChoice } from './views/setup'
import { degradedView } from './views/degraded'
import { swapsView } from './views/swaps'
import { backupView, bitcoinKeyView, nostrKeyView } from './views/backup'
import { bitcoinKey, nostrKey } from '../recovery'
import { faqView } from './views/faq'
import { SqliteAtomicSwapRepository } from '../atomic'
import { refundAtomicSend } from '../atomic/send'
import { vaultStats } from '../exit/vault'

import {
  sendView,
  sendConfirmView,
  sendResultView,
  submittedView,
  refreshResultView,
  renderOffboardsFragment,
} from './views/send'
import { qrSvg } from './qr'
import { DustChangeError, Ramps } from '@arkade-os/sdk'
import {
  classifyDestination,
  classifyVtxos,
  lightningPreview,
  arkswapdFeePercent,
  type LnPreview,
  offboardDustChange,
  offboardFeeSat,
  offboardMaxSat,
  type OffboardDustChange,
  type SendData,
} from '../send'
import {
  createOffboard,
  listRecentOffboards,
  markOffboardFailed,
  markOffboardSettled,
} from '../offboards'
import { sendSelected, splitHotPocket } from '../wallet_spend'
import { isNotYetDue, startRefresh, type IntentTap, type SettleOutcome } from '../refresh'

export interface SwrCaches {
  balance: AsyncCache<WalletBalance>
  // ArkInfo + VTXOs for the /send breakdown, fetched together (SEND_DESIGN §7).
  sendData: AsyncCache<SendData>
}

export type AppState =
  | { mode: 'setup' }
  | {
      // Account exists but the full bring-up (wallet/Lightning/nostr) failed —
      // typically the ASP being unreachable, which is exactly the
      // scenario unilateral exit exists for (docs/archive/EXIT_PLAN.md #07). Everything here
      // works without the ASP: the vault is sqlite, the onchain address is
      // derived from the nsec. index.ts retries the full boot every 60s and
      // promotes in place; open tabs reload on the 'mode-change' SSE event.
      mode: 'degraded'
      error: string
      since: number
      attempts: number
      // nsec-derived plain P2TR — CPFP fuel + sweep destination (docs/archive/EXIT_PLAN.md §2.4)
      onchainAddress: string
      // exit engine runs in BOTH non-setup modes (vault + nsec + esplora only)
      exitEngine: ExitEngine
    }
  | {
      mode: 'ready'
      // The Ark server this ready session is bound to — resolved from the
      // fresh-start row (config.json > row > defaults) at bootReady. /send and
      // /swaps/refund read it; cfg no longer carries the runtime URL.
      arkServerUrl: string
      wallet: Wallet
      /** Lightning rails; undefined = Ark-only. */
      lightning?: LightningRails
      nostr: NostrService
      offers: OfferService
      caches: SwrCaches
      // Shared SimplePool (same instance the nostr/offer subsystems use) —
      // /send needs it to resolve a CLINK noffer to an invoice (SEND_DESIGN §9).
      pool: SimplePool
      arkAddress: string
      // Onchain (boarding) receive handle + the ASP onboarding intent-fee
      // program (onchain-input CEL string), snapshotted at boot for the
      // dashboard's receive section.
      boardingAddress: string
      onboardingFeeProgram?: string
      // The wallet provider's accepted registrations — /refresh answers
      // "submitted" on its own intent's, not on a timer (src/refresh.ts).
      intentTap: IntentTap
      // Used by /send to read ArkInfo (dust + intent-fee programs) for the
      // VTXO breakdown and offboard fee preview. A second RestArkProvider
      // alongside the wallet's internal one is fine — it's stateless REST.
      arkProvider: RestArkProvider
      // Exit-proof mirroring scheduler (docs/archive/EXIT_PLAN.md #05) — the dashboard reads
      // its snapshot for the readiness tile; live updates ride SSE.
      proofSync: ProofSyncService
      exitEngine: ExitEngine
    }

/**
 * Shared mutable handle. `current` flips from 'setup' to 'ready' the moment
 * `bootReady` returns from a successful POST /setup, and stays 'ready' for
 * the rest of the process lifetime. Pass it to the web server so handlers
 * read the latest mode on every request without rewiring routes.
 */
export interface AppStateRef {
  current: AppState
}

export interface WebServerDeps {
  cfg: Config
  db: Db
  state: AppStateRef
  sseHub: SseHub
  outbox: OutboxWatcher
  /**
   * Operator DM sink for web-initiated money events (offboards; forwarded
   * into the shared LN-send/refund cores). A stable forwarder from index.ts
   * that no-ops until the notifier exists — safe to hold from setup mode.
   */
  notify?: NotifyFn
  /**
   * Brings up wallet → Lightning rails → nostr inside the same process. Called
   * from POST /setup after the account row is written. Throws if wiring up the
   * Ark/Lightning/relay clients fails — caller is responsible for cleaning up
   * the partial state (POST /setup deletes the just-created row on error).
   */
  bootReady: (privateKey: Uint8Array) => Promise<void>
  /**
   * Starts an account that already exists, the way a restart does: ready, or
   * degraded while the server is unreachable; never throws. The /setup import
   * ends here — a restored wallet is not undone because its server is down
   * for a moment.
   */
  startAccount?: (privateKey: Uint8Array) => Promise<void>
  /** Opens a backup image in memory (Platform.openImage). Absent: no import. */
  openImage?: (bytes: Uint8Array) => Db
  /**
   * The account the host knew this storage held, now missing from it
   * (Platform.knownAccount): setup offers only a restore.
   */
  lostAccount?: string
  /**
   * Validate the chosen server set before the /setup POST commits it. Injected
   * so tests can stub the network probe; production defaults to
   * validateServerSet (arkd getInfo network assert + the arkswapd pairing).
   */
  validateServer?: (set: ServerSet, network: Network) => Promise<ValidateResult>
  /**
   * The server set the host's override file pins (data/config.json on the
   * desktop), read fresh on every call — /setup shows and honors the pin.
   */
  serverOverrides: () => ServerOverrides
  /** Ark server / arkswapd / chain data reachability — the dashboard's services panel. */
  infra?: InfraHealth
}

/** The UI as a fetch handler; the host decides how requests reach it. */
export interface WebApp {
  fetch(req: Request): Response | Promise<Response>
  /** The route table, for the router test: path → the methods it serves. */
  routes: Record<string, Partial<Record<HttpMethod, unknown>>>
}

// A bridge database is a few MB; this only stops a wrong file from being read whole.
// How long POST /refresh waits for the Ark server's answer before saying it
// has none yet. Under the desktop's 30s idle cutoff (host/bun_web.ts); a phone
// can spend seconds reading chain state before it even registers.
const REFRESH_ANSWER_WITHIN_MS = 25_000

const MAX_IMPORT_BYTES = 64e6

export function createWebApp(deps: WebServerDeps): WebApp {
  const {
    cfg,
    db,
    state,
    sseHub,
    outbox,
    bootReady,
    startAccount,
    openImage,
    lostAccount,
    notify,
    validateServer = validateServerSet,
    serverOverrides,
  } = deps
  const canImport = openImage !== undefined && startAccount !== undefined

  const redirectToSetup = (): Response => seeOther('/setup')

  // The web UI's only exposure control is loopback binding — and loopback
  // binding is NOT a CSRF control: a page at any origin the operator merely
  // opens in a browser can POST to http://127.0.0.1:<port> (form posts are
  // "simple requests" — no CORS preflight, no SameSite cookie involved). Every
  // state-changing route therefore asserts the request came from the bridge's
  // own origin / Host:
  //   - Origin: a browser sends it for cross- AND same-origin POSTs. Absent
  //     (curl / non-browser tooling — the loopback operator themselves) is the
  //     trusted case. A present Origin must be loopback + our port.
  //   - Host: covers DNS-rebinding (an attacker domain resolving to 127.0.0.1
  //     would send Host: attacker.com against a loopback-bound server). Must
  //     be loopback.
  const isLoopbackHostname = (h: string): boolean => {
    const host = h.replace(/^\[|\]$/g, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  }
  const isLoopbackOrigin = (origin: string | null): boolean => {
    if (origin === null) return true
    let u: URL
    try {
      u = new URL(origin)
    } catch {
      return false
    }
    // URL.port is '' only for the default ports (80/443); our bind is always an
    // explicit port, so a non-empty mismatch means a non-bridge origin.
    return isLoopbackHostname(u.hostname) && String(u.port) === String(cfg.httpPort)
  }
  const loopbackHostHeader = (host: string | null): boolean => {
    if (host === null) return true
    try {
      return isLoopbackHostname(new URL(`http://${host}`).hostname)
    } catch {
      return false
    }
  }
  // Returns a 403 Response to reject when the request isn't from the bridge
  // itself, or null to allow. Wrap every state-changing POST handler with it.
  const csrfGuard = (req: Request): Response | null => {
    if (!isLoopbackOrigin(req.headers.get('origin'))) {
      return htmlResponse(
        sendResultView({ label: 'guard', ok: false, detail: 'cross-origin request rejected (CSRF guard)' }),
        { status: 403 },
      )
    }
    if (!loopbackHostHeader(req.headers.get('host'))) {
      return htmlResponse(
        sendResultView({ label: 'guard', ok: false, detail: 'unexpected Host header (DNS-rebinding guard)' }),
        { status: 403 },
      )
    }
    return null
  }
  // The account's x-only key — the Ark identity and the nostr key are the same
  // secp256k1 key — so the exit views count down OUR leaf (SM-55).
  const ourExitKey = (): Uint8Array | undefined => {
    const account = loadAccount(db)
    return account ? hexToBytes(getPublicKey(account.privateKey)) : undefined
  }
  // R4: GET (read) routes carry no Origin from most browsers, so the CSRF guard
  // can't see them — but DNS-rebinding reads (balance / history / exit / swaps)
  // are blocked the same way by asserting a loopback Host on every request.
  const readGuard = (req: Request): Response | null => {
    if (!loopbackHostHeader(req.headers.get('host'))) {
      return new Response('unexpected Host header', { status: 403 })
    }
    return null
  }

  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

  const fmtSats = (n: number): string => `${n.toLocaleString()} sats`

  const sendError = (label: string, detail: string): Response =>
    htmlResponse(sendResultView({ label, ok: false, detail }), { status: 400 })

  // Shared by the review + confirm offboard guards: explain the sub-dust
  // change window (a round cannot mint a change leaf below dust) and the two
  // ways out. Amounts are recipient-net, matching what the form asks for.
  const offboardDustDetail = (hit: OffboardDustChange, dust: bigint): string =>
    `This amount would leave ${hit.changeSat.toLocaleString()} sats of change — below dust ` +
    `(${dust.toLocaleString()} sats), and a settlement round cannot create a sub-dust change VTXO. ` +
    (hit.maxKeepingChangeSat !== null
      ? `Send ${hit.maxKeepingChangeSat.toLocaleString()} sats or less, or check Max to drain everything.`
      : 'Check Max to drain everything.')

  // Parse a positive-integer sats amount from form input. null = invalid.
  const parseSats = (raw: string): number | null => {
    const s = raw.trim()
    const n = Number.parseInt(s, 10)
    if (!Number.isFinite(n) || n <= 0 || String(n) !== s) return null
    return n
  }

  // Re-render the offboards fragment to every open tab. Called after a row is
  // inserted (pending) and again when its background promise settles/fails.
  const broadcastOffboards = (): void => {
    sseHub.broadcast('offboards-update', {
      html: renderOffboardsFragment(listRecentOffboards(db)).value,
    })
  }

  // All ready-only routes funnel through this guard: setup mode bounces to
  // /setup, degraded mode bounces to / (the degraded status page — the only
  // meaningful place until the exit tab lands). Otherwise hand back the
  // ready-mode handles so the caller doesn't have to re-narrow state.current.
  const requireReady = ():
    | { ok: true; ready: Extract<AppState, { mode: 'ready' }> }
    | { ok: false; response: Response } => {
    if (state.current.mode === 'setup') {
      return { ok: false, response: redirectToSetup() }
    }
    if (state.current.mode === 'degraded') {
      return { ok: false, response: seeOther('/') }
    }
    return { ok: true, ready: state.current }
  }

  const routes = defineRoutes(
    {
      '/setup': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          if (state.current.mode !== 'setup') return seeOther('/')
          const override = serverOverrides()
          return htmlResponse(
            setupView({
              choice: 'hoppe',
              configPinned: override.arkServerUrl != null,
              canImport,
              lostAccount,
            }),
          )
        },
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          if (state.current.mode !== 'setup') return seeOther('/')
          // The storage lost a wallet: a new one here would leave the old one
          // unreachable from this app without anyone having chosen that.
          if (lostAccount) return htmlResponse(setupView({ lostAccount, canImport }), { status: 409 })
          const form = await req.formData()
          const mode = form.get('mode')
          const pastedNsec =
            typeof form.get('nsec') === 'string' ? (form.get('nsec') as string) : ''

          // Server selection (fresh-start only, then immutable): the operator's
          // Ark server + arkswapd (default) or another operator's pair. Read
          // first so a re-render after any later error preserves the choice.
          // Trailing slash trimmed so URL joins don't double up.
          const override = serverOverrides()
          const configPinned = override.arkServerUrl != null
          const choice: ServerChoice = (form.get('server_choice') ?? 'hoppe').toString() === 'custom' ? 'custom' : 'hoppe'
          const trimUrl = (raw: string): string => raw.trim().replace(/\/+$/, '')
          const customArk = trimUrl((form.get('ark_url') ?? '').toString())
          const customSwap = trimUrl((form.get('arkswapd_url') ?? '').toString())
          const chosen: ServerSet =
            choice === 'custom'
              ? { arkServerUrl: customArk, arkswapdUrl: customSwap }
              : { arkServerUrl: ARK_SERVER_URL, arkswapdUrl: ARKSWAPD_URL }
          const serverArgs = { choice, customArk, customSwap, configPinned, canImport }

          if (choice === 'custom' && (!customArk || !customSwap)) {
            return htmlResponse(
              setupView({
                error: 'Enter both URLs for a custom server: the Ark server and its Lightning swap server (arkswapd).',
                pastedNsec,
                ...serverArgs,
              }),
              { status: 400 },
            )
          }

          let privateKey: Uint8Array
          let generated = false
          try {
            if (mode === 'generate') {
              privateKey = generatePrivateKey()
              generated = true
            } else if (mode === 'paste') {
              const raw = form.get('nsec')
              if (typeof raw !== 'string' || raw.trim() === '') {
                return htmlResponse(setupView({ error: 'nsec is required', ...serverArgs }), {
                  status: 400,
                })
              }
              privateKey = parseNsecInput(raw)
            } else {
              return htmlResponse(setupView({ error: 'invalid setup mode', ...serverArgs }), {
                status: 400,
              })
            }
          } catch (err) {
            return htmlResponse(
              setupView({
                error: `Could not parse nsec: ${err instanceof Error ? err.message : String(err)}`,
                pastedNsec,
                ...serverArgs,
              }),
              { status: 400 },
            )
          }

          // Validate the effective set (data/config.json still wins at runtime)
          // BEFORE any DB write. The choice is immutable — change = drain + fresh
          // sqlite — so a typo'd or wrong-network server here would brick the
          // install, a wrong-network arkd could silently strand funds on a
          // chain we can't reach (the load-bearing check), and an arkswapd of
          // another Ark server would park every Lightning send until its
          // refund. Nothing is persisted until this passes.
          const effective = effectiveServerSet(chosen, override)
          const check = await validateServer(effective, cfg.network)
          if (!check.ok) {
            return htmlResponse(setupView({ error: check.reason, pastedNsec, ...serverArgs }), {
              status: 400,
            })
          }

          // Server row + account are written together and rolled back together:
          // the choice locks exactly when the account exists (setup mode ends).
          setServerRow(db, chosen)
          const account = createAccount(db, privateKey)
          try {
            await bootReady(privateKey)
          } catch (err) {
            // Bring-up failed (usually the ASP unreachable). Undo BOTH rows so
            // the user retries from a clean DB. The just-generated (or pasted)
            // nsec is only in memory here — surface it in the error so a generate
            // run doesn't silently lose the key.
            db.query('DELETE FROM accounts WHERE id = ?').run(account.id)
            clearServerRow(db)
            const detail = err instanceof Error ? err.message : String(err)
            return htmlResponse(
              setupView({
                error:
                  `Saved the setup but failed to start the wallet: ${detail}. ` +
                  (generated
                    ? `The generated nsec was: ${nip19.nsecEncode(privateKey)} — save it if you want to retry with the same key.`
                    : 'Try again.'),
                ...serverArgs,
              }),
              { status: 500 },
            )
          }

          if (generated) {
            return htmlResponse(setupGeneratedView({ nsec: nip19.nsecEncode(privateKey) }))
          }
          return seeOther('/')
        },
      },
      // Restore a whole wallet from a Backup-tab file (APP_DESIGN.md §5.4) —
      // the way the key and its state move between hosts. Setup mode only: it
      // replaces every row, so it must never meet a live account.
      '/setup/import': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          if (state.current.mode !== 'setup') return seeOther('/')
          const override = serverOverrides()
          const fail = (importError: string, status = 400): Response =>
            htmlResponse(
              setupView({ importError, configPinned: override.arkServerUrl != null, canImport, lostAccount }),
              { status },
            )
          if (!openImage || !startAccount) return fail('This bridge cannot import a backup.', 501)

          const form = await req.formData()
          const file = form.get('backup')
          if (!(file instanceof Blob) || file.size === 0) return fail('Choose the backup file first.')
          if (form.get('one_instance') !== 'on') {
            return fail('Confirm that the bridge this backup came from is stopped for good.')
          }
          if (file.size > MAX_IMPORT_BYTES) {
            return fail(`That file is ${Math.round(file.size / 1e6)} MB — larger than any bridge backup (limit ${MAX_IMPORT_BYTES / 1e6} MB).`)
          }
          const bytes = new Uint8Array(await file.arrayBuffer())
          if (!looksLikeSqlite(bytes)) return fail('That file is not a bridge backup (not a SQLite database).')

          let image: Db
          try {
            image = openImage(asRollbackJournal(bytes))
          } catch (err) {
            return fail(`Could not open the backup: ${errMsg(err)}`)
          }
          let privateKey: Uint8Array
          try {
            ;({ privateKey } = prepareImage(image))
            // The same server check /setup makes, on the server the backup
            // runs on. A server that answers wrong (another network, a
            // mismatched pair) refuses the import; one that doesn't answer
            // doesn't — the wallet boots degraded and the exit tab works.
            const set = effectiveServerSet(getServerRow(image), override)
            const check = await validateServer(set, cfg.network)
            if (!check.ok && !check.unreachable) return fail(`The backup's server doesn't check out: ${check.reason}`)
            if (!check.ok) console.warn(`setup: import proceeds without the server — ${check.reason}`)
            const summary = copyImage(db, image)
            console.log(`setup: imported ${summary.npub} — ${summary.rows} rows in ${summary.tables} tables`)
          } catch (err) {
            return fail(err instanceof ImportError ? `Import refused: ${err.message}` : `Import failed: ${errMsg(err)}`)
          } finally {
            image.close()
          }
          await startAccount(privateKey)
          return seeOther('/')
        },
      },
      '/': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          if (state.current.mode === 'degraded') {
            return htmlResponse(degradedView({ state: state.current, stats: vaultStats(db) }))
          }
          const r = requireReady()
          if (!r.ok) return r.response
          // SWR: hand back the last cached balance immediately, kick off
          // a background refresh whose result lands via SSE. First visit
          // ever in this process renders "Loading…" until the fetch
          // resolves; subsequent visits flash the cached value, then
          // (sub-second) get the fresh one without a page reload.
          const { value: balance } = r.ready.caches.balance.snapshot()
          void r.ready.caches.balance.refresh()
          const { active } = listAllConnections(db)
          return htmlResponse(
            dashboardView({
              balance,
              exitReadiness: r.ready.proofSync.snapshot(),
              arkAddress: r.ready.arkAddress,
              boardingAddress: r.ready.boardingAddress,
              onboardingFeeProgram: r.ready.onboardingFeeProgram,
              noffer: r.ready.offers.snapshot().noffer,
              offerRelay: r.ready.offers.getRelayStatus(),
              activeConnections: active.length,
              infra: deps.infra?.snapshot(),
            }),
          )
        },
      },
      '/exit': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          // ready AND degraded — this page must hold with the ASP dead
          const feeRate = await st.exitEngine.feeRate()
          const nowSec = Math.floor(Date.now() / 1000)
          const rows: ExitRow[] = listVaultVtxos(db).map((vtxo) => {
            // one corrupt row must not 500 the emergency page — render it
            // unpriced instead
            let estimate = null
            try {
              estimate = estimateExit(db, vtxo.txid, vtxo.vout, feeRate)
            } catch {
              estimate = null
            }
            return {
              vtxo,
              ready: isVtxoExitReady(db, vtxo.txid, vtxo.vout),
              estimate,
              op: getExitOp(db, vtxo.txid, vtxo.vout),
            }
          })
          const funding = await st.exitEngine.fundingStatus()
          const dest = st.exitEngine.destStatus()
          // priced only when a send exists; a failed esplora read degrades to
          // "status unknown" instead of blocking the emergency page
          let sendInfo = null
          if (dest?.sendTxid) {
            try {
              sendInfo = await st.exitEngine.finalSendInfo()
            } catch {
              sendInfo = null
            }
          }
          // Same grace the betrayal DM and the dashboard badge honor — a
          // flag younger than this renders muted ("verifying"), not red.
          const graceSec = Math.ceil(EXIT_QUARANTINE_DM_GRACE_MS / 1000)
          return htmlResponse(
            exitView({
              rows,
              feeRate,
              degraded: st.mode === 'degraded',
              stats: vaultStats(db, nowSec, graceSec),
              nowSec,
              graceSec,
              fundingAddress: funding.address,
              fundingBalanceSat: funding.balanceSat,
              dest,
              summary: st.exitEngine.exitSummary(),
              sendInfo,
            }),
          )
        },
      },
      '/exit/:txid/:vout': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          const feeRate = await st.exitEngine.feeRate()
          const stepper = buildExitStepper({ db, ourXOnly: ourExitKey() }, txid, vout, feeRate)
          if (!stepper) return new Response('no such vtxo in the exit vault', { status: 404 })
          let estimate = null
          try {
            estimate = estimateExit(db, txid, vout, feeRate)
          } catch {
            estimate = null
          }
          const funding = await st.exitEngine.fundingStatus()
          const vaultRow = getVaultVtxo(db, txid, vout)
          const dest = st.exitEngine.destStatus()
          return htmlResponse(
            exitDetailView({
              stepper,
              estimate,
              funding,
              verifiedDest: dest?.verifiedAt ? dest.address : null,
              degraded: st.mode === 'degraded',
              quarantine:
                vaultRow && vaultRow.quarantinedAt !== null
                  ? {
                      at: vaultRow.quarantinedAt,
                      reason: vaultRow.quarantineReason,
                      expired:
                        vaultRow.expiresAt !== null &&
                        vaultRow.expiresAt <= Math.floor(Date.now() / 1000),
                    }
                  : null,
            }),
          )
        },
      },
      // One onchain status probe per request, fetched by the detail page's
      // fill-in loop after render — the initial stepper is DB-only so a long
      // chain can't stall the page (see statusFillIn in views/exit_detail.ts).
      '/exit/:txid/:vout/step/:stepTxid': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const st = state.current
          if (st.mode === 'setup') return new Response('setup required', { status: 409 })
          const { txid, stepTxid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          let explorer
          try {
            explorer = await st.exitEngine.explorer()
          } catch {
            return new Response('esplora unavailable', { status: 503 })
          }
          const probe = await probeExitStep({ db, explorer, ourXOnly: ourExitKey() }, txid, vout, stepTxid)
          if (!probe) return new Response('no such step', { status: 404 })
          // a step sitting in the mempool gets its fee context (package rate
          // vs next block, boost button) — priced best-effort, the plain
          // status line renders regardless
          let boost = null
          if (probe.status === 'mempool') {
            try {
              const info = await st.exitEngine.stepBoostInfo(txid, vout, stepTxid)
              if (info) boost = { txid, vout, info }
            } catch {
              // unpriceable — plain line
            }
          }
          return Response.json({
            status: probe.status,
            stepHtml: stepLine(probe.step, boost).value,
            waitHtml: probe.wait ? stepLine(probe.wait).value : undefined,
            sweepHtml: probe.sweep ? stepLine(probe.sweep).value : undefined,
          })
        },
      },
      // Fee/confirmation status of the sweep tx once an op is 'swept' —
      // fetched by the detail page after render, same pattern as the step
      // probes. 204 = nothing to correct (no sweep, or esplora can't see it).
      '/exit/:txid/:vout/sweep-status': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const st = state.current
          if (st.mode === 'setup') return new Response('setup required', { status: 409 })
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          const feeRate = await st.exitEngine.feeRate()
          const stepper = buildExitStepper({ db, ourXOnly: ourExitKey() }, txid, vout, feeRate)
          if (!stepper) return new Response('no such vtxo in the exit vault', { status: 404 })
          let info = null
          try {
            info = await st.exitEngine.sweepBoostInfo(txid, vout)
          } catch {
            info = null
          }
          if (!info) return new Response(null, { status: 204 })
          return Response.json({
            sweepHtml: sweepStatusLine(txid, vout, stepper.sweep, info).value,
          })
        },
      },
      // One-button fee boost for a stuck unroll package: replace its CPFP
      // child at the next-block rate (single preset on purpose — the user
      // shouldn't be asked to pick a fee rate mid-emergency).
      '/exit/:txid/:vout/boost/:stepTxid': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid, stepTxid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          try {
            await st.exitEngine.boostStep(txid, vout, stepTxid)
          } catch (err) {
            return htmlResponse(
              exitActionError('Boost', txid, vout, err instanceof Error ? err.message : String(err)),
              { status: 400 },
            )
          }
          return seeOther(`/exit/${txid}/${vout}`)
        },
      },
      '/exit/:txid/:vout/boost-sweep': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          try {
            await st.exitEngine.boostSweep(txid, vout)
          } catch (err) {
            return htmlResponse(
              exitActionError('Boost', txid, vout, err instanceof Error ? err.message : String(err)),
              { status: 400 },
            )
          }
          return seeOther(`/exit/${txid}/${vout}`)
        },
      },
      '/exit/:txid/:vout/start': {
        POST: (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          // fire-and-forget: the engine queues + drives the op, progress
          // streams back over the exit-op SSE event
          st.exitEngine.startExit(txid, vout)
          return seeOther(`/exit/${txid}/${vout}`)
        },
      },
      // Operator override for a quarantined row: "I can explain this
      // disappearance myself (e.g. spent from another wallet in a way the
      // bridge can't verify) — stop keeping its proofs." Destructive on
      // purpose and quarantine-gated: evidence-verified rows never need it
      // and live rows must not be droppable by a misclick.
      '/exit/:txid/:vout/forget': {
        POST: (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          const row = getVaultVtxo(db, txid, vout)
          if (!row) return new Response('no such vtxo in the exit vault', { status: 404 })
          if (row.quarantinedAt === null) {
            return new Response('only quarantined vtxos can be forgotten', { status: 409 })
          }
          removeVtxo(db, txid, vout)
          gcOrphanProofs(db)
          return seeOther('/exit')
        },
      },
      '/exit/:txid/:vout/sweep': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const { txid } = req.params
          const vout = Number.parseInt(req.params.vout, 10)
          if (!Number.isInteger(vout)) return new Response('bad vout', { status: 400 })
          try {
            // dest=verified routes the sweep straight to the challenge-verified
            // final-send address (skips the fuel hop); anything else = default
            let destAddress: string | undefined
            const form = await req.formData().catch(() => null)
            if (form?.get('dest') === 'verified') {
              const dest = st.exitEngine.destStatus()
              if (!dest?.verifiedAt) {
                throw new Error('no challenge-verified destination on file')
              }
              destAddress = dest.address
            }
            await st.exitEngine.sweep([{ txid, vout }], destAddress)
          } catch (err) {
            return htmlResponse(
              exitSweepError(txid, vout, err instanceof Error ? err.message : String(err)),
              { status: 400 },
            )
          }
          return seeOther(`/exit/${txid}/${vout}`)
        },
      },
      '/exit/dest': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const form = await req.formData()
          const address = String(form.get('address') ?? '')
          const result = st.exitEngine.issueDest(address)
          if (!result.ok) {
            return htmlResponse(exitFinalError('Challenge', result.reason), { status: 400 })
          }
          return seeOther('/exit')
        },
      },
      '/exit/dest/verify': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          const form = await req.formData()
          const signature = String(form.get('signature') ?? '')
          const result = st.exitEngine.verifyDest(signature)
          if (!result.ok) {
            return htmlResponse(exitFinalError('Signature verification', result.reason), {
              status: 400,
            })
          }
          return seeOther('/exit')
        },
      },
      '/exit/dest/clear': {
        POST: (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          st.exitEngine.clearDest()
          return seeOther('/exit')
        },
      },
      '/exit/final-send': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          try {
            await st.exitEngine.finalSend()
          } catch (err) {
            return htmlResponse(
              exitFinalError('Final send', err instanceof Error ? err.message : String(err)),
              { status: 400 },
            )
          }
          return seeOther('/exit')
        },
      },
      '/exit/final-send/boost': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const st = state.current
          if (st.mode === 'setup') return redirectToSetup()
          try {
            await st.exitEngine.boostFinalSend()
          } catch (err) {
            return htmlResponse(
              exitFinalError('Final-send boost', err instanceof Error ? err.message : String(err)),
              { status: 400 },
            )
          }
          return seeOther('/exit')
        },
      },
      '/connections': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          const { active, revoked } = listAllConnections(db)
          const connectionStatuses = new Map<number, RelayStatus[]>()
          const spentNowMsat = new Map<number, number>()
          const now = new Date()
          for (const c of active) {
            connectionStatuses.set(c.id, r.ready.nostr.getRelayStatus(c.relays))
            spentNowMsat.set(c.id, cycleSpentMsat(db, c, now))
          }
          return htmlResponse(
            connectionsListView({
              active,
              revoked,
              connectionStatuses,
              spentNowMsat,
              outboxPanel: {
                bootstrap: outbox.getBootstrapRelayStatus(),
                outbox: outbox.getOutboxRelayStatus(),
                outboxSource: outbox.getOutboxSource(),
              },
            }),
          )
        },
      },
      '/connections/new': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          return htmlResponse(newConnectionForm())
        },
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const form = await req.formData()
          const rawLabel = form.get('label')
          const rawBudget = form.get('budget_sats')
          const label =
            typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel.trim() : null
          const budgetSatsStr =
            typeof rawBudget === 'string' && rawBudget.trim() !== '' ? rawBudget.trim() : null

          let budgetMsat: number | null = null
          if (budgetSatsStr !== null) {
            const n = Number.parseInt(budgetSatsStr, 10)
            if (!Number.isFinite(n) || n < 0 || String(n) !== budgetSatsStr) {
              return htmlResponse(
                newConnectionForm({
                  error: 'budget must be a non-negative integer (sats)',
                  label: label ?? undefined,
                  budgetSats: budgetSatsStr,
                  budgetRenewal:
                    typeof form.get('budget_renewal') === 'string'
                      ? (form.get('budget_renewal') as string)
                      : undefined,
                }),
                { status: 400 },
              )
            }
            budgetMsat = n * 1000
          }

          // Renewal is meaningless without a cap — unlimited connections are
          // stored as 'never' regardless of what the form said. Missing/empty
          // field also defaults to 'never' (lenient for hand-rolled POSTs);
          // only an explicit unknown value is rejected.
          const rawRenewal = form.get('budget_renewal')
          let budgetRenewal: BudgetRenewal = 'never'
          if (budgetMsat !== null && typeof rawRenewal === 'string' && rawRenewal !== '') {
            const parsed = parseBudgetRenewal(rawRenewal)
            if (parsed === null) {
              return htmlResponse(
                newConnectionForm({
                  error: 'budget renewal must be one of: never, daily, weekly, monthly',
                  label: label ?? undefined,
                  budgetSats: budgetSatsStr ?? undefined,
                }),
                { status: 400 },
              )
            }
            budgetRenewal = parsed
          }

          const { connection, uri } = createConnection(db, {
            label,
            // Snapshot the outbox at this moment — the URI baking it
            // in is what NWC clients will use forever, even if the
            // outbox list changes later.
            relays: outbox.getOutboxRelays(),
            budgetMsat,
            budgetRenewal,
          })
          // Publish the info event and start listening for requests
          // immediately — without this, the client wouldn't see kind 13194
          // until the next bridge restart and would refuse to connect.
          // publishToRelays inside is best-effort, so a flaky relay won't
          // block the response.
          await r.ready.nostr.registerConnection(connection)
          return htmlResponse(
            newConnectionResultView({
              connectionId: connection.id,
              uri,
              qrSvg: qrSvg(uri),
            }),
          )
        },
      },
      '/connections/:id': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          const id = Number.parseInt(req.params.id, 10)
          if (!Number.isFinite(id)) return new Response('Invalid id', { status: 400 })
          const conn = findConnectionById(db, id)
          if (!conn) return new Response('Not found', { status: 404 })
          const transactions = db
            .query<TransactionRow, [number]>(
              `SELECT * FROM transactions WHERE connection_id = ? ORDER BY created_at DESC LIMIT 200`,
            )
            .all(id)
          return htmlResponse(
            connectionDetailView({
              conn,
              spentNowMsat: cycleSpentMsat(db, conn, new Date()),
              transactions,
              relays: r.ready.nostr.getRelayStatus(conn.relays),
            }),
          )
        },
      },
      '/connections/:id/revoke': {
        POST: (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const id = Number.parseInt(req.params.id, 10)
          if (!Number.isFinite(id)) {
            return new Response('Invalid id', { status: 400 })
          }
          // Look up the connection before flipping revoked_at so we can
          // tell the nostr service which service pubkey to drop. After
          // the UPDATE, listActiveConnections / findConnectionByServicePubkey
          // both treat the row as gone, so this has to happen first.
          const conn = findConnectionById(db, id)
          revokeConnection(db, id)
          if (conn) r.ready.nostr.unregisterConnection(conn.servicePubkeyHex)
          return seeOther('/connections')
        },
      },
      '/noffer/regenerate': {
        // Operator-initiated: mint a fresh noffer from the current outbox
        // relay (e.g. after swapping a flaky relay out of the NIP-65 list)
        // and move the subscription to it. Invalidates previously shared
        // copies of the old code — that's the point.
        POST: (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          r.ready.offers.regenerate()
          return seeOther('/')
        },
      },
      '/swaps': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          const url = new URL(req.url)
          const msg = url.searchParams.get('msg')
          return htmlResponse(
            swapsView({
              swaps: new SqliteAtomicSwapRepository(db).list(),
              nowSec: Math.floor(Date.now() / 1000),
              notice: msg ? { ok: url.searchParams.get('ok') === '1', text: msg } : undefined,
            }),
          )
        },
      },
      // Manual refund of an atomic send whose T has passed (refund leaf,
      // F+server — arkswapd not involved). PRG: redirect back with the outcome
      // so a reload can't re-fire the spend.
      '/swaps/refund': {
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const form = await req.formData()
          const swapId = (form.get('swapId') ?? '').toString()
          const back = (ok: boolean, text: string): Response =>
            seeOther(`/swaps?ok=${ok ? '1' : '0'}&msg=${encodeURIComponent(text)}`)
          if (!swapId) return back(false, 'swapId is required')
          try {
            const res = await refundAtomicSend(
              { wallet: r.ready.wallet, arkServerUrl: r.ready.arkServerUrl, db, esploraUrl: cfg.esploraUrls[0], notify },
              swapId,
            )
            return back(true, `refunded ${res.amount.toLocaleString()} sats (arkTx ${res.txid.slice(0, 12)}…)`)
          } catch (err) {
            return back(false, `refund failed: ${errMsg(err)}`)
          }
        },
      },

      '/history': {
        // Unified wallet history, keyset-paginated (created_at, id) strictly
        // backwards — no offsets, no totals, so the query cost is one indexed
        // range read regardless of table size. The mirrored kinds (nwc_ln,
        // offboard) are re-synced from their source tables right before the
        // read; everything else was written final by its own flow.
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          try {
            syncHistoryFromSources(db)
          } catch (err) {
            console.warn('history: source sync failed (rendering stale states):', err)
          }
          const before = parseHistoryCursor(new URL(req.url).searchParams.get('before'))
          const page = listHistoryPage(db, { before: before ?? undefined, limit: 50 })
          return htmlResponse(historyView({ page, isFirstPage: before === null }))
        },
      },
      '/backup': {
        // Degraded mode needs it most: the ASP is gone and the vault is the money.
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          if (state.current.mode === 'setup') return redirectToSetup()
          return htmlResponse(backupView())
        },
      },
      '/backup/download': {
        // POST behind the CSRF guard, not a GET link: the file carries the nsec,
        // and a GET could be fired by any page the operator opens — straight
        // into their downloads folder.
        POST: (req) => {
          const g = csrfGuard(req)
          if (g) return g
          const account = loadAccount(db)
          if (!account) return redirectToSetup()
          const npub = nip19.npubEncode(getPublicKey(account.privateKey))
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
          // Marked rollback-journal so the file opens anywhere as it is — the
          // desktop's WAL header would make a lone copy unopenable.
          return new Response(asRollbackJournal(db.serialize()), {
            headers: {
              'content-type': 'application/vnd.sqlite3',
              'content-disposition': `attachment; filename="bridge-${npub.slice(0, 12)}-${stamp}.sqlite"`,
              'cache-control': 'no-store',
            },
          })
        },
      },
      '/backup/key': {
        // The key on screen (APP_DESIGN.md §5.4): what show-nsec / show-btc-key
        // print on a desktop, for a host with no terminal. POST + CSRF for the
        // same reason as the download; a ticked confirmation because a key on a
        // phone's screen ends up in screenshots and over shoulders.
        POST: async (req) => {
          const g = csrfGuard(req)
          if (g) return g
          const account = loadAccount(db)
          if (!account) return redirectToSetup()
          const form = await req.formData()
          if (form.get('confirm') !== 'on') {
            return htmlResponse(backupView({ error: 'Tick the box first: the key is about to be on screen.' }), {
              status: 400,
            })
          }
          const which = form.get('which')
          const page =
            which === 'bitcoin'
              ? bitcoinKeyView(bitcoinKey(account.privateKey, cfg.network))
              : which === 'nostr'
                ? nostrKeyView(nostrKey(account.privateKey))
                : null
          if (!page) return new Response('which: nostr or bitcoin', { status: 400 })
          console.log(`backup: key shown (${which})`)
          return htmlResponse(page, { headers: { 'cache-control': 'no-store' } })
        },
      },
      '/faq': {
        // Static content, no wallet reads — serve it in degraded mode too (it
        // explains exactly the situation a degraded operator is in).
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          if (state.current.mode === 'setup') return redirectToSetup()
          return htmlResponse(faqView())
        },
      },
      '/send': {
        GET: async (req) => {
          const g = readGuard(req)
          if (g) return g
          const r = requireReady()
          if (!r.ok) return r.response
          // SWR: render from the cached snapshot instantly (or a loading
          // placeholder on a cold cache), then refresh in the background and
          // push the fresh breakdown over SSE. Same pattern as dashboard.
          const { value } = r.ready.caches.sendData.snapshot()
          void r.ready.caches.sendData.refresh()
          return htmlResponse(
            sendView({
              value,
              offboards: listRecentOffboards(db),
            }),
          )
        },
        // Review step: parse + classify + compute the full breakdown (what's
        // billed, the fee, and the total leaving the wallet), then render a
        // confirm page. No funds move here — /send/confirm executes.
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const ready = r.ready
          const form = await req.formData()
          const destination = (form.get('destination') ?? '').toString().trim()
          const amountRaw = (form.get('amount') ?? '').toString()
          const isMax = (form.get('max') ?? '').toString() === '1'

          const rail = classifyDestination(destination)
          if (!rail) return sendError('send', 'destination is required')

          if (rail === 'clink') {
            // Resolve the noffer to a bolt11, then fold into the LN confirm
            // path (SEND_DESIGN §9). Amount is required unless the offer is
            // fixed-price; we decode to learn that.
            let pointer
            try {
              pointer = nofferDecode(destination)
            } catch (err) {
              return sendError('clink', `invalid noffer: ${errMsg(err)}`)
            }
            let amountSats: number | undefined
            if (pointer.priceType !== OfferPriceType.Fixed) {
              const a = parseSats(amountRaw)
              if (a === null) return sendError('clink', 'amount is required for this offer (sats)')
              amountSats = a
            }
            let result = await requestNofferInvoice({ pool: ready.pool, noffer: destination, amountSats })
            // code 3 (expired/moved) with a forwarding `latest` → retry once.
            if (!result.ok && result.kind === 'error' && result.code === 3 && result.latest) {
              result = await requestNofferInvoice({ pool: ready.pool, noffer: result.latest, amountSats })
            }
            if (!result.ok) return sendError('clink', clinkErrorMessage(result))

            const clinkPreview = await previewInvoice(ready, result.bolt11)
            if (typeof clinkPreview === 'string') return sendError('clink', `offer invoice: ${clinkPreview}`)
            return htmlResponse(
              sendConfirmView({
                title: 'CLINK offer (Lightning)',
                destination: result.bolt11, // confirm pays the resolved invoice
                amountField: '',
                isMax: false,
                rows: [
                  { label: 'Payee', value: clinkPreview.payee ?? '—' },
                  { label: 'Description', value: clinkPreview.description || '—' },
                  ...lnFeeRows(clinkPreview),
                ],
                note: `Resolved from a CLINK noffer to a Lightning invoice. Confirm pays the invoice. ${lnRailNote(clinkPreview)}`,
              }),
            )
          }

          if (rail === 'lightning') {
            const preview = await previewInvoice(ready, destination)
            if (typeof preview === 'string') return sendError('lightning', preview)
            return htmlResponse(
              sendConfirmView({
                title: 'Lightning payment',
                destination,
                amountField: '',
                isMax: false,
                rows: [
                  { label: 'Payee', value: preview.payee ?? '—' },
                  { label: 'Description', value: preview.description || '—' },
                  ...lnFeeRows(preview),
                ],
                note: lnRailNote(preview),
              }),
            )
          }

          if (rail === 'ark') {
            const amount = parseSats(amountRaw)
            if (amount === null) return sendError('ark', 'amount must be a positive integer (sats)')
            return htmlResponse(
              sendConfirmView({
                title: 'Ark offchain send',
                destination,
                amountField: String(amount),
                isMax,
                rows: [
                  { label: 'Destination', value: destination },
                  { label: 'Amount', value: fmtSats(amount) },
                  { label: 'Fee', value: fmtSats(0) },
                  { label: 'Total leaving wallet', value: fmtSats(amount) },
                ],
              }),
            )
          }

          // Onchain offboard. The entered amount is what the RECIPIENT gets;
          // the fee is added on top, so total out = amount + fee.
          const arkInfo = await ready.arkProvider.getInfo()
          const buckets = classifyVtxos(
            await ready.wallet.getVtxos({ withRecoverable: true }),
            arkInfo.dust,
          )
          let recipientSat: number
          let feeSat: number
          let totalOut: number
          if (isMax) {
            const max = offboardMaxSat(arkInfo, buckets)
            if (max === null) {
              return sendError('onchain', 'Total minus fee is below dust — cannot offboard.')
            }
            recipientSat = max
            feeSat = offboardFeeSat(arkInfo, buckets.roundTotalSat)
            totalOut = buckets.roundTotalSat
          } else {
            const recipient = parseSats(amountRaw)
            if (recipient === null) {
              return sendError('onchain', 'amount must be a positive integer (sats)')
            }
            const dustHit = offboardDustChange(arkInfo, buckets, recipient)
            if (dustHit) return sendError('onchain', offboardDustDetail(dustHit, arkInfo.dust))
            recipientSat = recipient
            feeSat = offboardFeeSat(arkInfo, recipient)
            totalOut = recipient + feeSat
          }
          return htmlResponse(
            sendConfirmView({
              title: 'Onchain — collaborative offboard',
              destination,
              amountField: isMax ? String(recipientSat) : amountRaw.trim(),
              isMax,
              rows: [
                { label: 'Destination', value: destination },
                { label: 'Recipient receives', value: fmtSats(recipientSat) },
                { label: 'Offboard fee', value: fmtSats(feeSat) },
                { label: 'Total leaving wallet', value: fmtSats(totalOut) },
              ],
              note: 'Waits for a settlement round to commit (~minutes). Submitted in the background and tracked under "Onchain exits".',
            }),
          )
        },
      },
      '/send/confirm': {
        // Execute the reviewed send. Re-classify the destination (don't trust
        // the round-trip) and run the rail: Ark/LN block (instant–seconds),
        // onchain offboard is fire-and-forget (a round can take >10 min).
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const ready = r.ready
          const form = await req.formData()
          const destination = (form.get('destination') ?? '').toString().trim()
          const amountRaw = (form.get('amount') ?? '').toString()
          const isMax = (form.get('max') ?? '').toString() === '1'

          const rail = classifyDestination(destination)
          if (!rail) return sendError('send', 'destination is required')

          if (rail === 'lightning') {
            let decoded
            try {
              decoded = decodeInvoice(destination)
            } catch (err) {
              return sendError('lightning', `invalid invoice: ${errMsg(err)}`)
            }
            // Ledger row before the await (can take minutes) so an in-flight
            // send is visible on /history; a restart mid-send terminalizes it
            // via sweepInterruptedWebSends (the swap itself resumes safely).
            const claim = claimWebLnSend(db, {
              paymentHash: decoded.paymentHash,
              amountMsat: (decoded.amountSats ?? 0) * 1000,
              description: decoded.description || null,
            })
            if (claim !== 'claimed') {
              return htmlResponse(
                sendResultView({
                  label: 'lightning',
                  ok: claim === 'settled' ? true : 'pending',
                  detail:
                    claim === 'settled'
                      ? 'this invoice is already paid — see History'
                      : 'this invoice is already being paid by an earlier confirm — its outcome lands on History and Swaps',
                }),
                { status: 409 },
              )
            }
            try {
              if (!ready.lightning) throw new Error('this wallet has no Lightning rail configured')
              const res = await sendLightning(
                {
                  lightning: ready.lightning,
                  wallet: ready.wallet,
                  arkServerUrl: ready.arkServerUrl,
                  db,
                  notify,
                },
                destination,
              )
              void ready.caches.balance.refresh()
              void ready.caches.sendData.refresh()
              // Same amount/fee split as everywhere else: the invoice nominal
              // is what the payee got, the gap (swap fee + any drain residue)
              // is our cost — res.amount alone is the fee-inclusive total.
              const nominalSats = decoded.amountSats ?? 0
              const feeSats = Math.max(0, res.amount - nominalSats)
              settleWebLn(db, decoded.paymentHash, { feesMsat: feeSats * 1000, txid: res.txid })
              return htmlResponse(
                sendResultView({
                  label: 'lightning',
                  ok: true,
                  detail: `paid ${nominalSats} sats (+ ${feeSats} sats fee)\npreimage ${res.preimage}\narkTxid ${res.txid}`,
                }),
              )
            } catch (err) {
              failWebLn(db, decoded.paymentHash, errMsg(err))
              return htmlResponse(
                sendResultView({ label: 'lightning', ok: false, detail: errMsg(err) }),
                { status: 500 },
              )
            }
          }

          if (rail === 'ark') {
            const amount = parseSats(amountRaw)
            if (amount === null) return sendError('ark', 'amount must be a positive integer (sats)')
            try {
              const txid = await sendSelected(
                { wallet: ready.wallet, db, arkInfo: await ready.arkProvider.getInfo() },
                { address: destination, amount },
              )
              recordArkSend(db, { amountSats: amount, destination, txid })
              void ready.caches.balance.refresh()
              void ready.caches.sendData.refresh()
              return htmlResponse(
                sendResultView({ label: 'ark', ok: true, detail: `arkTxid ${txid}` }),
              )
            } catch (err) {
              recordArkSend(db, { amountSats: amount, destination, error: errMsg(err) })
              return htmlResponse(
                sendResultView({ label: 'ark', ok: false, detail: errMsg(err) }),
                { status: 500 },
              )
            }
          }

          // Onchain: collaborative offboard, fire-and-forget. The entered amount
          // is the recipient net; gross allocated = amount + fee so the
          // destination receives exactly what was shown. Max omits the amount
          // for a true drain (a numeric "max" would leave a fee-sized change).
          const arkInfo = await ready.arkProvider.getInfo()
          const buckets = classifyVtxos(
            await ready.wallet.getVtxos({ withRecoverable: true }),
            arkInfo.dust,
          )
          let amountArg: bigint | undefined
          let recipientSat: number
          let feeSat: number
          if (isMax) {
            const max = offboardMaxSat(arkInfo, buckets)
            if (max === null) {
              return sendError('onchain', 'Total minus fee is below dust — cannot offboard.')
            }
            amountArg = undefined
            feeSat = offboardFeeSat(arkInfo, buckets.roundTotalSat)
            recipientSat = max
          } else {
            const recipient = parseSats(amountRaw)
            if (recipient === null) {
              return sendError('onchain', 'amount must be a positive integer (sats)')
            }
            const dustHit = offboardDustChange(arkInfo, buckets, recipient)
            if (dustHit) return sendError('onchain', offboardDustDetail(dustHit, arkInfo.dust))
            feeSat = offboardFeeSat(arkInfo, recipient)
            recipientSat = recipient
            amountArg = BigInt(recipient + feeSat)
          }

          const row = createOffboard(db, {
            address: destination,
            amountSat: recipientSat,
            feeSat,
            isMax,
          })
          // Ledger twin — `offboards` stays the source of truth; the
          // background settle/fail below reaches history via
          // syncHistoryFromSources, so this is the only offboard hook.
          recordOffboard(db, {
            offboardId: row.id,
            amountSat: recipientSat,
            feeSat,
            address: destination,
            createdAt: row.created_at,
          })
          broadcastOffboards()
          void (async () => {
            try {
              const txid = await new Ramps(ready.wallet).offboard(
                destination,
                arkInfo.fees,
                amountArg,
              )
              markOffboardSettled(db, row.id, txid)
              notify?.(
                'offboard',
                () =>
                  `offboard: ${recipientSat.toLocaleString()} sats -> ${destination.slice(0, 12)}…${destination.slice(-4)} settled (ark tx ${txid.slice(0, 12)}…)`,
              )
            } catch (err) {
              // The pre-submit guard normally catches the sub-dust change
              // window; this maps the race leftovers (balance moved between
              // confirm and round) to the same explanation.
              const reason =
                err instanceof DustChangeError
                  ? `change ${err.change} sats is below dust (${err.dustAmount} sats) — send less or use Max`
                  : errMsg(err)
              markOffboardFailed(db, row.id, reason)
              notify?.(
                'offboard',
                () =>
                  `offboard: ${recipientSat.toLocaleString()} sats -> ${destination.slice(0, 12)}…${destination.slice(-4)} FAILED: ${reason}`,
              )
            }
            broadcastOffboards()
            void ready.caches.balance.refresh()
            void ready.caches.sendData.refresh()
          })()

          return htmlResponse(
            submittedView({
              title: 'Offboard submitted',
              lines: html`<p>Sending <strong>${recipientSat.toLocaleString()} sats</strong>${isMax ? ' (max)' : ''} to <code>${destination}</code> via a collaborative exit.</p>`,
            }),
          )
        },
      },
      '/refresh': {
        // Consolidate-all: wallet.settle() with no params folds every VTXO
        // (incl. sub-dust + swept) + confirmed boarding into one fresh VTXO.
        // The page waits for the Ark server's answer to the intent itself
        // (src/refresh.ts): accepted → "submitted" and the round completes in
        // the background (balance follows over SSE); refused → why. arkd's
        // expiry-gap rule refuses while every coin has a long way to expiry —
        // a normal answer, not a failure. Not a money-out action → no durable row.
        POST: async (req) => {
          const csrf = csrfGuard(req)
          if (csrf) return csrf
          const r = requireReady()
          if (!r.ok) return r.response
          const ready = r.ready
          const refreshCaches = (): void => {
            void ready.caches.balance.refresh()
            void ready.caches.sendData.refresh()
          }
          const outcome = await startRefresh({
            tap: ready.intentTap,
            settle: (hooks) =>
              ready.wallet.settle(undefined, undefined, hooks).then(async (txid) => {
                // Same post-consolidation split the auto-refresh does — the
                // manual button must not leave a differently-shaped wallet.
                try {
                  await splitHotPocket({
                    wallet: ready.wallet,
                    db,
                    arkInfo: await ready.arkProvider.getInfo(),
                  })
                } catch (err) {
                  console.warn('refresh: hot pocket split failed (wallet is consolidated):', err)
                }
                return txid
              }),
            answerWithinMs: REFRESH_ANSWER_WITHIN_MS,
          })
          const logOutcome = (res: SettleOutcome): void => {
            if (res.ok) {
              console.log(`refresh: consolidated — arkTxid ${res.txid}`)
              refreshCaches()
            } else if (isNotYetDue(errMsg(res.err))) console.log('refresh: not due yet — the server declined it')
            else console.error(`refresh failed: ${errMsg(res.err)}`)
          }

          switch (outcome.kind) {
            case 'submitted':
              void outcome.done.then(logOutcome)
              return htmlResponse(
                refreshResultView({
                  pill: 'pending',
                  word: 'Submitted',
                  detail:
                    'The Ark server accepted the refresh. It lands with the next settlement round, ' +
                    'usually within a few minutes, and the balance updates on its own when it does.',
                }),
              )
            case 'no-answer':
              void outcome.done.then(logOutcome)
              return htmlResponse(
                refreshResultView({
                  pill: 'pending',
                  word: 'No answer yet',
                  detail:
                    'The Ark server has not answered yet (a slow connection, or the wallet is still ' +
                    'preparing). Nothing to do here: if the refresh goes through, the balance updates ' +
                    'on its own; if not, nothing changes.',
                }),
              )
            case 'settled':
              logOutcome({ ok: true, txid: outcome.txid })
              return htmlResponse(
                refreshResultView({ pill: 'settled', word: 'Done', detail: `Consolidated — arkTxid ${outcome.txid}` }),
              )
            case 'rejected': {
              const msg = errMsg(outcome.err)
              if (isNotYetDue(msg)) {
                logOutcome({ ok: false, err: outcome.err })
                return htmlResponse(
                  refreshResultView({
                    pill: 'preconfirmed',
                    word: 'Not yet',
                    detail:
                      'Your coins still have plenty of time before they expire, so the Ark server ' +
                      'is not refreshing them yet. The wallet refreshes them on its own as they get ' +
                      'closer to expiry.',
                  }),
                )
              }
              console.error(`refresh failed: ${msg}`)
              return htmlResponse(refreshResultView({ pill: 'failed', word: 'Failed', detail: msg }), { status: 400 })
            }
          }
        },
      },
      '/events': {
        GET: (req) => {
          const g = readGuard(req)
          if (g) return g
          // Server-Sent Events feed for live UI updates. Open one per
          // browser tab; nostr-side and (later) wallet-side state changes
          // get fanned out through sseHub.broadcast.
          let activeCtl: ReadableStreamDefaultController<Uint8Array> | null = null
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeCtl = controller
              sseHub.add(controller)
              // Initial snapshots so a freshly-opened tab has current
              // state without waiting for the next change event.
              sseHub.sendTo(
                controller,
                'outbox-update',
                outboxPanelPayload({
                  bootstrap: outbox.getBootstrapRelayStatus(),
                  outbox: outbox.getOutboxRelayStatus(),
                  outboxSource: outbox.getOutboxSource(),
                }),
              )
              if (state.current.mode === 'ready') {
                const ready = state.current
                for (const c of listAllConnections(db).active) {
                  sseHub.sendTo(
                    controller,
                    'connection-update',
                    connectionRelayPayload(c.id, ready.nostr.getRelayStatus(c.relays)),
                  )
                }
              }
            },
            cancel() {
              if (activeCtl) sseHub.remove(activeCtl)
            },
          })
          // req.signal aborts on client disconnect; without this the
          // controller leaks into sseHub forever and every broadcast
          // tries to enqueue into a dead stream.
          req.signal.addEventListener('abort', () => {
            if (activeCtl) {
              sseHub.remove(activeCtl)
              try {
                activeCtl.close()
              } catch {
                // already closed
              }
            }
          })
          return new Response(stream, {
            headers: {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache, no-transform',
              connection: 'keep-alive',
            },
          })
        },
      },
    },
  )
  const router = createRouter(routes, () => new Response('Not Found', { status: 404 }))
  return { fetch: router.fetch, routes }
}

/**
 * The /send confirm breakdown for a bolt11: decoded, then priced with
 * arkswapd's fee rule (exact — it fronts the routing). A string is the
 * user-facing refusal.
 */
async function previewInvoice(ready: { lightning?: LightningRails }, invoice: string): Promise<LnPreview | string> {
  if (!ready.lightning) return 'this wallet has no Lightning rail configured'
  let feePercent: number
  try {
    feePercent = await arkswapdFeePercent(ready.lightning.arkswapdUrl)
  } catch (err) {
    return `arkswapd did not answer its fee rule: ${(err instanceof Error ? err.message : String(err))}`
  }
  let preview: LnPreview
  try {
    preview = lightningPreview(invoice, feePercent)
  } catch (err) {
    return `invalid invoice: ${(err instanceof Error ? err.message : String(err))}`
  }
  if (!preview.amountSats || preview.amountSats <= 0) return '0-amount invoices are not supported'
  return preview
}

function lnFeeRows(p: LnPreview): Array<{ label: string; value: string }> {
  return [
    { label: 'Fee', value: `${p.feeSat.toLocaleString()} sats (${p.feePercent}%, routing included)` },
    { label: 'Total leaving wallet', value: `${p.totalSat.toLocaleString()} sats` },
  ]
}

function lnRailNote(_p: LnPreview): string {
  return "Paid through arkswapd's atomic swap: the total above leaves your wallet and arkswapd pays the Lightning routing. The swap spends whole coins worth at least the total plus dust, and the excess comes straight back as one coin. If the payment fails, the funds come back."
}
