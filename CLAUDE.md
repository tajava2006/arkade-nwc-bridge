# CLAUDE.md

You are working on **arkade-nwc-bridge**, a single-process Bun
service that exposes an Ark-Protocol-backed Lightning wallet over
[NIP-47 (Nostr Wallet Connect)](https://github.com/nostr-protocol/nips/blob/master/47.md).
Read [`DESIGN.md`](DESIGN.md) for the *why* (architecture decisions,
schema rationale, footguns); this file is just the orientation.

## Project shape

```
src/
  defaults.ts                — static config (network, ASP, http bind/port)
                               + OUTBOX_FALLBACK_PUBKEY,
                               OUTBOX_BOOTSTRAP_RELAYS, NWC_RELAYS_FALLBACK.
                               No env vars
  config.ts                  — Config + configFrom(overrides) over
                               defaults, serverOverridesFrom (the server
                               pins). Reading the override file is the
                               host's (host/bun_config.ts)
  account.ts                 — accounts table CRUD (loadAccount /
                               createAccount / parseNsecInput / generate)
  import.ts                  — the /setup restore: check a backup image
                               (integrity, migrations, an account) and
                               copy every table into the live db in one
                               transaction (APP_DESIGN.md §5.4)
  recovery.ts                — the key as nsec/npub and as address + WIF +
                               tr() descriptor, with the notes; shared by
                               scripts/show-*.ts and /backup/key
  server_config.ts           — bridge_server single-row CRUD +
                               resolveServerSet (config.json > row >
                               defaults) + validateServerSet. The fresh-
                               start Ark server + arkswapd pair, then
                               immutable; checkSwapPairing compares the
                               Ark signer key arkswapd serves
  db.ts                      — the Db contract (a bun:sqlite subset the
                               core types against) + initSchema +
                               append-only MIGRATIONS. Opening a file is
                               the host's (host/bun_db.ts)
  history.ts                 — unified wallet-history ledger (HISTORY_DESIGN.md):
                               one row per money event on every rail; mirrored
                               kinds (nwc_ln ← transactions, offboard ←
                               offboards) re-synced wholesale by
                               syncHistoryFromSources, keyset pagination on
                               (created_at, id) for /history
  boarding_history.ts        — onchain-deposit watcher, RECORDING only (the
                               SDK's VtxoManager does the actual boarding
                               auto-settle): getBoardingUtxos delta on a 60s
                               interval, boarding_seen watermark (first pass
                               baselines — no backfill), own-boarding-input
                               sweep suppression, esplora-confirmed settles
  wallet.ts                  — privateKey → SingleKey → Wallet (in-memory repos)
  boarding_reads.ts          — the wallet's on-chain deposit reads made
                               lenient: an unreadable chain answers no
                               deposits, so settle/refresh, balance, boot and
                               the SDK's renewal poll go on with the VTXOs;
                               .strict() for the history watcher
  infra_health.ts            — Ark server / arkswapd / chain data reachability
                               from the calls the bridge makes anyway (provider
                               calls observed in place, push-ws state) — no
                               probes; the dashboard's Services panel
  lightning_config.ts        — data/config.json `lightning` block (arkswapd
                               URL), strict; the solver-era keys refuse with
                               the reason. Pins Lightning over the /setup
                               row; a config.json that pins the Ark server
                               without it ⇒ Ark-only boot, LN methods refuse
  ln_send.ts                 — sendLightning: every amount → atomic send
                               (arkswapd, D11); LnSendUnresolved keeps the
                               NWC row pending, too few coins → LnSendRefused
                               (insufficientFunds)
  ln_receive.ts              — issueInvoice: EVERY amount → atomic receive on
                               arkswapd (D10: NIP-57 description hash) + the
                               reconcile that claims and flips NWC rows
  ln_ledger.ts               — settle/failOutgoing (pending-gated, + budget
                               counter), reconcileAtomicSendRows (M1 — the
                               crash-window settle, also at boot)
  exit/                      — unilateral exit (EXIT_DESIGN.md). ASP-free:
                               vault.ts (offline proof store — exit_proof_txs
                               + exit_vtxos incl. quarantine), proof_sync.ts +
                               sync_service.ts (mirror proofs while the ASP is
                               alive; GC is evidence-gated), evidence.ts
                               (classify a disappearance: verified spend by
                               OUR key / settlement absorption via value
                               conservation (no-forfeit sub-dust refresh) /
                               local expiry / unproven→quarantine),
                               esplora.ts (pickEsplora),
                               vault_indexer.ts (serve Unroll.Session offline),
                               csv.ts (CSV-elapsed judgment), estimate.ts
                               (offline exit cost), engine.ts + ops.ts (drive
                               the session, exit_ops table, sweep, funding),
                               boost.ts + broadcasts.ts (stuck-package fee
                               re-boost: replace the CPFP child via RBF and
                               resubmit the package; sweep RBF; tip height at
                               broadcast for "waiting N blocks"),
                               chain_order.ts (spends-DAG layout for display —
                               arkd's BFS array stays Session's input),
                               stepper.ts (per-vtxo DAG model: DB-only build +
                               one-tx-at-a-time status probes),
                               dest.ts + dest_verify.ts + final_send.ts
                               (final send: challenge-verified destination —
                               BIP-322/legacy signature proof of control,
                               exit_dest table — then an exact-fee no-change
                               send-all of the fuel P2TR, RBF-boostable)
  atomic/push_ws.ts          — push channel for atomic swaps: subscribes
                               arkswapd's swap.update ws (/v1/ws) by swap id
                               and pokes the reconciler on transitions. Pure
                               accelerator — the 30s reconciler stays the
                               backstop; dead endpoint degrades to polling.
                               URL derived from the arkswapd URL; its state
                               is arkswapd's row on the Services panel
  polyfills.ts               — @noble/curves + @scure/btc-signer ESM warming
                               (bun async-ESM require trap) + EventSource shim
  core.ts                    — createBridge(platform) → { fetch, stop }:
                               three-mode boot (setup / ready / degraded);
                               owns the shared SimplePool + relay-status
                               dispatch + gated relay watchdog + the exit
                               engine + proof-sync. Runs unchanged in the
                               Android WebView worker (APP_DESIGN.md) — no
                               Bun/Node builtins (test/unit/core_portable)
  index.ts                   — the desktop host: banner, createBridge,
                               Bun.serve, SIGINT/SIGTERM teardown
  host/                      — the hosts' glue. Desktop: bun_config.ts
                               (data/config.json discovery, dbPath),
                               bun_db.ts (bun:sqlite file + WAL), bun_web.ts
                               (Bun.serve over the core's fetch). Android:
                               worker.ts (the worker entry: WasmDb on OPFS,
                               Platform, "Starting…" until the core is up,
                               reports the account to the service's
                               files/account.json — Platform.knownAccount),
                               port_ingress.ts (message port ↔ Request/
                               Response framing, APP_DESIGN.md §6.2),
                               worker_page.ts (the service page: starts the
                               worker, hands it the port), wasm_db.ts (Db
                               over sqlite-wasm, matched to bun:sqlite by
                               test/unit/wasm_db.test.ts)
  nostr/
    connections.ts           — connections table CRUD + URI builder;
                               Connection.relays persisted per row
    crypto.ts                — nip44_v2 / nip04 (request encryption tag
                               picks; default nip04 per NIP-47 legacy rule)
    outbox.ts                — NIP-65 watcher: over OUTBOX_BOOTSTRAP_RELAYS,
                               two separate kind-10002 subs — the account
                               key (primary, via setPrimaryPubkey once it
                               exists) and OUTBOX_FALLBACK_PUBKEY (operator).
                               Active set = user > operator > NWC_RELAYS_FALLBACK
                               (getOutboxSource reports which); exposes that +
                               bootstrap / outbox relay status snapshots.
                               Also watches the primary key's kind-10050 DM
                               relay list (getDmRelays/hasDmRelayList) — the
                               notifier's gate + publish targets; never feeds
                               the NWC relay set
    notifier.ts              — NIP-17 self-DM operational notifications:
                               notify(kind, buildThunk) enqueues, a single
                               drain loop gift-wraps (nip17.wrapEvent, to our
                               own npub) and publishes to the 10050 relays.
                               Never throws, never awaited by callers; no
                               10050 ⇒ items gate-dropped after a 30s grace.
                               NOTIFY_KINDS is the per-category toggle seam
                               (all on today; `enabled` dep for a future
                               settings surface). Hook sites thread the
                               stable `notify` forwarder from core.ts
    pool.ts                  — BridgePool: SimplePool with relay.onclose
                               guarded by identity (no orphaned sockets
                               when a dead relay's idle timer fires)
    publish.ts               — shared best-effort publishToRelays (allSettled,
                               per-relay warn, never throws)
    relay_gate.ts            — the one place that decides whether a NEW
                               socket to a relay may be opened: per-relay
                               exponential backoff (5s → 5min, jittered).
                               Installed as pool.allowConnectingToRelay;
                               direct callers use gate.ensure()
    persistent_sub.ts        — self-healing subscription wrapper: one
                               sub per relay, re-issues the REQ whenever
                               the socket goes away (the only recovery
                               path — the pool runs without
                               enableReconnect);
                               cross-relay event dedupe via alreadyHaveEvent
    service.ts               — takes the shared SimplePool, one SubCloser
                               per connection over conn.relays;
                               registerConnection/unregisterConnection for
                               live (un)subscription on web mutations
  handlers/
    get_info.ts              — capabilities; no notifications advertised
    get_balance.ts           — (available + recoverable) × 1000 msat
    make_invoice.ts          — invoice via the shared LN-receive core
                               (ln_receive.ts, same core as the CLINK noffer):
                               an atomic receive on arkswapd for any amount,
                               1:1 (packages/arkswap-core/PROTOCOL.md)
    pay_invoice.ts           — via ln_send.ts (atomic, any amount);
                               amount stays the invoice nominal, fees_paid =
                               our cost; an unresolved outcome leaves the row
                               pending (INTERNAL, do not retry)
    lookup_invoice.ts        — connection-scoped SELECT
    list_transactions.ts     — connection-scoped, from/until/limit/offset
  lib/
    descriptor.ts            — Bitcoin Core descriptor checksum (show-btc-key)
    budget.ts                — budget renewal windows (computed from
                               (renewal, now), never stored) + cycleSpentMsat
                               ('never' reads the spent_msat counter,
                               periodic sums transactions in-window)
    cache.ts                 — AsyncCache: SWR with dedupe + debounce + listeners
    sse_watchdog.ts          — wraps the SDK's SSE reader: no event (arkd
                               heartbeats every 60 s) for 3 min → close it
                               with the dropped-connection error, so the
                               SDK reconnects (APP_DESIGN.md §7.2)
    errors.ts                — NwcError + NIP-47 error code union
    html.ts                  — auto-escaping tagged-template HTML + raw()
    methods.ts               — SUPPORTED_METHODS (info event + dispatch)
    msat.ts                  — sat ↔ msat with exact-multiple check
    relay_status.ts          — RelayStatus type + outbox-panel /
                               per-connection fragment renderers
    sse.ts                   — SseHub: tracks open browser SSE streams,
                               sendTo / broadcast / ping / closeAll
    transaction.ts           — TransactionRow + NIP-47 mapping
  web/
    server.ts                — createWebApp: the route table + guards →
                               fetch(Request); AppState (setup|ready|
                               degraded) carries wallet/swaps/nostr/caches +
                               exitEngine/proofSync; /events opens an SSE
                               stream per browser tab; loopback only
    router.ts                — the route table → fetch, same dispatch as
                               Bun's native routes (test/unit/router.test.ts
                               compares the two); seeOther = relative 303
    qr.ts                    — `qr` package wrapper (SVG)
    views/                   — server-rendered pages incl. setup.ts,
                               degraded.ts, exit.ts + exit_detail.ts,
                               backup.ts (the Backup tab: POST
                               /backup/download = the whole DB, rollback-
                               journal image, CSRF-guarded; POST /backup/key
                               = the key on screen behind a ticked confirm,
                               no-store), setup.ts (also the restore form →
                               POST /setup/import, and the restore-only page
                               when the host knew an account the storage
                               lost); layout.ts injects the SSE client JS
packages/                    — bun workspace packages (root package.json `workspaces`)
  arkswap-core/              — the swap PROTOCOL, shared by both ends: 4-leaf
                               shared vtxo + VHTLC scripts, tx builders/presigns,
                               the timing policy (vhtlc.ts) each side checks the
                               other against, funding-coin selection, chain
                               backends (bitcoind / esplora). Imported as
                               `arkswap-core`; one copy so client and server
                               can't drift — a protocol change lands on both
                               sides in one commit
  arkswapd/                  — the swap provider (the server side of every LN
                               send and receive, any amount — D10/D11; was
                               `subdustd` until 2026-11-29): own entrypoint +
                               Dockerfile (build context = this repo root),
                               imports only arkswap-core. Same no-env rule: one
                               strict JSON config (unknown keys fail boot). See
                               packages/arkswapd/README.md; float.ts renews its
                               own float, onchain.ts enforces the VHTLC on chain,
                               lnd/internal.ts settles one user paying another's
                               invoice on the two rows (no Lightning)
android/                     — the Android host (APP_DESIGN.md): Gradle
                               project, Kotlin HostService (FGS owning the
                               engine's WebView) + LoopbackServer (token-
                               gated HTTP on 127.0.0.1 → the worker's port;
                               captures attachment responses for SAF) +
                               MainActivity (the UI WebView). build.sh
                               bundles src/host/worker*.ts into the assets
scripts/
  show-nsec.ts               — recovery: print npub/nsec from sqlite
  show-btc-key.ts            — recovery: same key as WIF + tr() descriptor
                               for import into any descriptor wallet (both
                               through src/recovery.ts, like /backup/key)
data/                        — sqlite file (gitignored)
```

## Dev commands

```bash
bun run dev            # bun --hot run src/index.ts
bun run start          # plain run
bun run typecheck      # tsc --noEmit
bun run test           # unit + nostr + integration on bun:sqlite
bun run test:wasm      # the same files on sqlite-wasm (the Android driver)
android/build.sh [install]   # worker bundle → assets → debug APK
```

Tests open databases only through `test/helpers/db.ts` (`openTempDb` /
`openMemoryDb`), so both runs cover them; type a test's handle as `Db`
(`src/db.ts`), not bun's `Database`.

The web UI lives at http://127.0.0.1:4282 by default. First-run
flow: open `/setup` to paste or generate an nsec; the bridge stays
in setup-mode (all other routes redirect there) until the account
row exists. Logs go to stdout; when running in background pipe to
`/tmp/bridge.log` for `tail`-friendly debugging.

## Conventions

- **Mainnet, alpha SDKs.** Treat every change as production-adjacent;
  small-amount testing yes, but no "let me try something weird"
  against real funds without explicit user approval.
- **Migrations are append-only** ([`src/db.ts`](src/db.ts)). Never
  edit a shipped migration's SQL — bump the version and write a
  correction.
- **Don't auto-commit.** Wait for the user to ask. Cross-repo
  preference; if you're unsure, summarize the diff and ask.
- **Comments capture *why* the non-obvious thing.** Names already
  carry *what*. Don't restate the obvious or reference the current
  PR/issue.
- **NWC error codes:** throw `NwcError` from handlers; the nostr
  service maps it to NIP-47's error envelope. Unwrapped errors
  become `INTERNAL` — fine as a fallback but prefer specificity.
- **Publishing is best-effort.** Use `publishToRelays` in
  [`src/nostr/publish.ts`](src/nostr/publish.ts), never raw
  `Promise.all(pool.publish(...))` — a single timing-out relay
  must not crash the bridge.
- **Notifier hooks must stay fire-and-forget.** Every operator-DM call
  is `notify?.(kind, () => \`...\`)` placed AFTER an existing state
  transition succeeds; the thunk runs inside the notifier's try/catch,
  so hook sites never add throw/await risk to a money path. Any db
  read that decides WHETHER to notify gets its own try/catch (see the
  recv gates). Don't notify from two places for one event — each event
  has one owning site (see the kind comments in notifier.ts).
- **Web → Nostr direction only.** Web calls
  `NostrService.registerConnection` / `unregisterConnection` via
  its narrow interface. Don't reach into pool/handler internals
  from web code.
- **Shared SimplePool.** `core.ts` constructs `new BridgePool({
  enablePing: true })` ([`src/nostr/pool.ts`](src/nostr/pool.ts): a
  SimplePool whose relays can only remove themselves from it — the stock
  one let a dead relay's idle timer evict its live replacement and orphan
  the socket) and hands it to both
  the outbox watcher and the nostr service. Don't construct a
  second pool in a subsystem — `listConnectionStatus` must stay the
  single source of truth, otherwise the outbox panel and
  per-connection rows can disagree on whether a relay is up.
- **Connection isolation.** `lookup_invoice` / `list_transactions`
  MUST filter on `connection_id` — a client can only see its own
  activity. The operator-facing /history page reads the separate
  `history` ledger instead (HISTORY_DESIGN.md); never widen
  `transactions` with non-NWC rows — its NOT-NULL connection FK and
  `incoming|outgoing` type vocabulary are what keep NIP-47 responses
  clean. (`wallet.getTransactionHistory()` stays banned: full recompute
  per call, no pagination — the old ark-side tab was removed for that.)
- **Live UI = SSE fragments.** Pool callbacks fire in `core.ts` and
  dispatch named events through `SseHub` (`outbox-update`,
  `connection-update`, `balance-status`, `infra-status`). Layout
  JS swaps `innerHTML` on `[data-outbox-panel]` /
  `[data-connection-relay-summary="<id>"]` /
  `[data-connection-relay-detail="<id>"]` /  `[data-balance]` /
  `[data-infra]`.
  Pre-rendered HTML on the server keeps the
  client script ~20 lines; no client-side templating.

## Hot footguns

- **No env vars.** Static defaults live in [`src/defaults.ts`](src/defaults.ts);
  the nsec lives in the `accounts` sqlite table and the chosen Ark server +
  arkswapd in the single-row `bridge_server` table — both written at `/setup`.
  Don't reintroduce `.env` parsing — it was deliberately removed so the
  bridge is "clone + `bun run dev`" with no setup ritual. The one
  opt-in override is `./data/config.json` (loaded by
  [`src/host/bun_config.ts`](src/host/bun_config.ts)) for the docker deployment case —
  any `Config` field present overrides the matching default, missing
  fields fall through. For **the Ark server and arkswapd** the runtime value is
  `resolveServerSet` ([`src/server_config.ts`](src/server_config.ts)):
  `data/config.json` > `bridge_server` row > defaults, so a docker/regtest
  config.json still wins over the fresh-start row. They travel as a pair: a
  config.json that pins `arkServerUrl` pins Lightning with it (`lightning`,
  strictly parsed; absent ⇒ Ark-only — never the row's or the default
  arkswapd, which would be another Ark server's), and the operator's arkswapd
  is the default only beside the operator's Ark server. The file is intentionally
  absent from a fresh clone; don't add it to defaults or examples checked
  into the repo. `nostrRelays` in the same
  file replaces OUTBOX_BOOTSTRAP_RELAYS + NWC_RELAYS_FALLBACK (private
  relay / regtest): the bridge then opens no other relay.
- **Two-phase boot.** [`src/core.ts`](src/core.ts) either calls
  `bootReady` at once (account exists — a failure degrades, never throws,
  and the web app comes up after that first attempt) or brings the web app
  up in setup mode and waits for POST `/setup` to call it. Don't reorder this
  to "wallet first" — there's no nsec (nor a chosen Ark server) to hand
  the wallet until setup completes. `bootReady` resolves the server set from
  the `bridge_server` row at entry (not at process start — the row
  doesn't exist yet on a fresh boot) and stamps them into the ready
  AppState; POST `/setup` validates then writes the row + account
  together and rolls BOTH back on bring-up failure. AppState lives in
  [`src/web/server.ts`](src/web/server.ts).
- **Reference clones live one level up** in the operator workspace's
  `reference/` (`../nips/`, `../luds/`, `../lightning-address/`,
  `../nostr-tools/`, `../ts-sdk/`, `../arkd/`, …) — they
  were consolidated there so they're not duplicated per-app. They're
  gitignored convenience clones for reading source only; nothing here
  imports from them (the `nostr-tools/...` imports are the npm package).
  One soft dependency: `regtest-e2e/env.sh` will *reuse* a sibling
  `../ts-sdk/regtest` checkout of arkade-regtest to avoid a duplicate
  clone — but the repo is standalone regardless, via its own
  `regtest-e2e/arkade-regtest` submodule (auto-inited on first drill).
  Don't link to them from anything that gets committed — public links
  will 404. External URLs are in [DESIGN.md §10](DESIGN.md). Refresh
  them via the workspace's `update-refs.sh`, not a bridge npm script.
- **A "degraded — checkpoint exit delay rejected" boot means the ASP
  advertises a checkpoint exit delay below our floor.** The floor is
  `MIN_CHECKPOINT_EXIT_DELAY_SECONDS` (86016n, mainnet-class only) in
  `wallet.ts`, enforced by the bridge itself (`assertCheckpointExitDelay`)
  before the wallet is built — SDK 0.5 dropped its own 86400s floor and the
  option that used to carry ours (its floor is 512s). 86016 is arkd's stock
  86400s as it survives BIP-68's 512-second units, so a stock ASP passes. Do
  NOT "fix" a rejection by reading the delay from the server: the floor's
  whole job is to reject an ASP that advertises a shorter delay than we
  accept. This only concerns the checkpoint script; vtxo addresses derive
  from `unilateralExitDelay`.
- **The ark dependency chain must stay a single instance.**
  `@arkade-os/sdk` pins `@noble/curves` / `@scure/base` /
  `@scure/btc-signer` exactly. Running ahead of those pins puts two
  copies of the same library in the tree: `tsc` rejects it outright
  (`Wallet` vs `IWallet`, "separate declarations of a private property"),
  and the failure mode where it *doesn't* is worse — two `Transaction`
  classes on a money path. The `overrides` block in package.json is what
  holds the line; `./update-deps.sh` compares each override with what the
  SDK declares and stops on a mismatch. Bump those three by hand only when
  the SDK bumps its own pins. (`@noble/hashes` 2.0.1 also
  sits in the tree via nostr-tools — off the ark signing path, left alone.)
- **dust+ swaps ride the VHTLC; only sub-dust trusts the funder.** Since
  F32 (`packages/arkswap-core/PROTOCOL.md`) a swap of dust or more uses the
  SDK VHTLC — both sides have a unilateral leaf, and both check the other's
  timeouts (`checkSendOffer` / `checkReceiveBeforeClaim` in
  `packages/arkswap-core/src/vhtlc.ts`) before committing. Below dust the 4-leaf script
  stays: its claimer has no unilateral path, so a funder who unrolls
  mid-payment keeps up to `a` (< dust, less than the unroll costs). The
  timing inequalities are PROTOCOL.md's "Timing" — change a delay or window only
  against them. The bridge's on-chain side is the exit engine: a receive
  VHTLC is vaulted before the preimage leaves us, and R1/R5 receives and S4
  sends are handed to it (`startExit`); it sweeps swap vtxos on its own.
- **`transactions.amount_msat` = the BOLT11 nominal, both
  directions; `fees_paid_msat` = our cost.** Wallet movement is
  derived (incoming credits amount − fees, outgoing debits
  amount + fees), never stored — storing it double-shows the fee
  in clients that render amount and fee side by side, and NIP-57
  receipt validation requires the bolt11 amount to equal the zap
  request's (a 21-sat zap must read 21). Invoices are never
  inflated; receives are 1:1 today (no fee on the atomic receive), and
  any future receive fee comes out of what lands on Ark — the receiver's
  cost, not the payer's. Rationale: DESIGN.md §5 "Amount semantics".
- **`recoverable` balance is sub-dust VTXOs, not "broken funds".**
  Include it in `get_balance` responses.
- **One subscription per connection, on `conn.relays`.** Each
  connection has its own relay set (`relays_json` column), baked
  from the outbox watcher at create time. A
  single multi-pubkey filter would create a race window on revoke;
  per-connection SubCloser map makes revoke O(1) Map.delete with
  no race. Outbox updates affect *new* connections only — existing
  ones keep their relays for life, even if the operator's NIP-65
  list changes underneath. `cfg.nwcRelays` doesn't exist.
- **Never open a relay socket around the gate, and keep
  `enableReconnect` off.** Reconnects used to run on fixed 5s timers
  (one per persistent sub + the watchdog) with no backoff: ~175k
  handshakes/day against a relay that refuses us, which got the
  operating IP blocked by nos.lol / nostr.mom / relay.damus.io
  (2026-10). On top of that, nostr-tools' internal reconnect loop
  raced our own recovery and leaked one live socket per outage (the
  pool forgets a relay object that keeps reconnecting by itself).
  Now: the pool has no `enableReconnect`, so a lost socket closes its
  subs and leaves the pool; [`persistent_sub.ts`](src/nostr/persistent_sub.ts)
  re-issues the REQ on a 5s tick; and
  [`relay_gate.ts`](src/nostr/relay_gate.ts) — installed as
  `pool.allowConnectingToRelay` — decides whether that tick may touch
  the network (5s doubling to a 5min cap; a connection must hold 60s
  before the count resets, so connect-then-kick relays keep
  escalating). Subscribes and publishes are covered by the hook;
  anything calling `pool.ensureRelay` directly must use
  `relayGate.ensure()` instead — which also supplies the connect
  timeout: nostr-tools shares one connection promise per relay and
  only its creator sets a timeout, so one bare `ensureRelay` against a
  relay that drops SYNs hangs every publish/subscribe that joins it.
  For the same reason boot never awaits a relay: `startNostrService`
  subscribes and publishes info events in the background. Long-lived subs still MUST go through
  `openPersistentSub`, never raw `pool.subscribeMany` — a raw sub dies
  with its socket and nothing brings it back.
- **URL canonicalization.** `SimplePool` parses relay URLs via
  WHATWG URL (`wss://nos.lol` → `wss://nos.lol/`), and pool
  callbacks emit the canonical form. Use `normalizeRelayUrl` from
  [`src/nostr/outbox.ts`](src/nostr/outbox.ts) when comparing —
  raw `bootstrap.includes(url)` against unnormalized constants
  silently misses.
- **Wallet.dispose() is in the shutdown path** — it tears down the
  VtxoManager poll + ContractWatcher SSE + ArkProvider SSE so the
  Ark server sees a clean disconnect.

## When to read what

- *adding a NWC method* → [`src/nostr/service.ts`](src/nostr/service.ts)
  dispatch + [`src/lib/methods.ts`](src/lib/methods.ts) (advertise) +
  add handler under `src/handlers/`. NIP-47 spec: §10 of DESIGN.md.
- *schema change* → [`src/db.ts`](src/db.ts) (append migration).
  TransactionRow shape lives in [`src/lib/transaction.ts`](src/lib/transaction.ts).
- *swap lifecycle questions* → [`src/ln_send.ts`](src/ln_send.ts) /
  [`src/ln_receive.ts`](src/ln_receive.ts) / [`src/ln_ledger.ts`](src/ln_ledger.ts),
  [DESIGN.md §5](DESIGN.md) for the flow.
- *UI change* → [`src/web/views/`](src/web/views/); routes in
  [`src/web/server.ts`](src/web/server.ts).
- *relay status / outbox behavior* → [`src/nostr/outbox.ts`](src/nostr/outbox.ts)
  for discovery, dispatch in [`src/core.ts`](src/core.ts),
  fragment renderers in [`src/lib/relay_status.ts`](src/lib/relay_status.ts).
- *adding a live-pushed UI fragment* → [`src/lib/sse.ts`](src/lib/sse.ts)
  is the broadcast hub; emit named events from `core.ts`, swap
  innerHTML on a `data-*` slot from `layout.ts`'s SSE script.
- *adding an SWR-cached read* → [`src/lib/cache.ts`](src/lib/cache.ts)
  + wire `.seed()` / `.onUpdate()` in `core.ts`; the route reads
  `.snapshot()` and fires `.refresh()` without awaiting.
- *bridge-native send (operator sends own funds: Ark / LN / onchain
  offboard), consolidate-all refresh, fee/sweep & sub-dust semantics,
  rail-aware VTXO breakdown* → [SEND_DESIGN.md](SEND_DESIGN.md).
- *unified wallet history (/history): why a separate `history` table,
  mirrored vs self-owned kinds, keyset cursor, the boarding-deposit
  watcher + watermark, accepted gaps (sends made elsewhere on the same key, plain ark receives)* →
  [HISTORY_DESIGN.md](HISTORY_DESIGN.md); code in `src/history.ts` +
  `src/boarding_history.ts`, view in `src/web/views/history.ts`.
- *bridge-native receive (dashboard handles: Ark address / CLINK noffer /
  onchain boarding), CLINK offers + NIP-57 zaps, native onboarding vs a
  chain swap, why a fixed boarding address is safe (relative CSV
  timelock), send↔receive ramp symmetry* → [RECEIVE_DESIGN.md](RECEIVE_DESIGN.md).
- *unilateral exit (ASP-free VTXO recovery): proof vault, degraded boot,
  Unroll.Session reuse via the stub indexer, per-vtxo execution, CPFP/sweep
  from the nsec P2TR, the /exit tab* → [EXIT_DESIGN.md](EXIT_DESIGN.md); the
  code is under `src/exit/` + `src/web/views/exit*`. Implementation planning,
  spike results, and the regtest drill are in [docs/archive/EXIT_PLAN.md](docs/archive/EXIT_PLAN.md).
- *the swap protocol itself (both scripts, the timing rules C0–R5, who can
  do what on chain, accepted limits)* →
  [packages/arkswap-core/PROTOCOL.md](packages/arkswap-core/PROTOCOL.md);
  the arkswapd operator CLI → [packages/arkswapd/README.md](packages/arkswapd/README.md).
- *finished plans and audits (how a feature got here)* → `docs/archive/`
  — history, not the current design.
- *why a decision was made* → [DESIGN.md](DESIGN.md) §2 / §6 / §9.
