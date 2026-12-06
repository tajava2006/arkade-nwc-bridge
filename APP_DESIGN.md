# APP_DESIGN.md — one core, two hosts (desktop + Android)

Status: **draft**, 2026-12-04, branch `epic/app-port`. Evidence for every
"proven" below is in [`spikes/android-host/README.md`](spikes/android-host/README.md).
Open items are marked **Q-…** (unknown) or **D-…** (decision pending data).

## 1. Goal and the hard constraint

Run the bridge as a phone app that keeps working with the app closed —
answering NWC, receiving Lightning through the CLINK offer and arkswapd,
mirroring exit proofs, auto-refreshing — the way Amber keeps signing with its
UI gone. The desktop keeps running the same bridge it runs today.

**C1 — one core.** Everything that *decides* exists once: policy, SQL and
migrations, the swap protocol, money paths, the exit engine, the views. Code
that exists per platform is limited to **host glue**:

- binding the storage engine,
- HTTP ingress (how a UI request reaches the core),
- process lifecycle (start, stop, restart, boot),
- OS integrations (notifications, battery).

A feature that would need a second implementation of core logic on one
platform is dropped on that platform, not forked. (The user's rule: a
fragmented core is unmaintainable for this codebase, so a port that needs
one is abandoned even if it works.)

Non-goals: iOS. Replacing Bun on the desktop or server. A new UI — the
existing server-rendered pages are the UI on both hosts. Two live instances
of one key (§8.4).

## 2. Why this shape

**Residency depends on who owns the JS runtime, not on the language.** Amber
signs in the background because its signing code lives in Application scope,
which a `specialUse` foreground service keeps alive (START_STICKY, boot
receiver, battery exemption). cliprelay can't do the same: its TS lives in
the WebView an Activity owns (wry's `WryActivity`), so it dies when that
Activity does. The way through for TS is to give the WebView to the service
instead.

| option | verdict |
|---|---|
| **System WebView owned by a FGS, core in a module Worker** | **chosen.** Same TS, same npm graph as Bun; the browser-first SDK runs as-is; proven S1–S3 |
| Embedded Node (nodejs-mobile) | stuck on Node 18; `@arkade-os/sdk` needs ≥ 22.13; upstream Node doesn't target Android |
| Rewrite the core in Rust/Go (arkade rust-sdk / go-sdk exist) | arkswap-core is shared with arkswapd, so it's either two protocol implementations (breaks C1) or rewriting the server too; years of mainnet-hardened TS thrown away |
| Activity-owned WebView (cliprelay's shape) | dies with the Activity — not resident |
| QuickJS / Hermes embedding | no fetch, WebSocket, streams or OPFS; we'd be rebuilding a browser |

## 3. What the spike proved

Emulator API 36 (Android 16), WebView 133, then a real phone overnight
(Galaxy S22+, Android 16 / One UI 8, WebView 158, 2026-12-04/05). Raw
numbers: `spikes/android-host/README.md`.

- **S1, residency.** Swiped away, screen off, forced deep Doze, with and
  without battery exemption: every request answered (17/17, 16/16), and the
  worker's 30 s timer fired every 30 s with no throttling. The renderer held
  `oom_score_adj` 201 next to the service's 200, while another app's
  default-policy renderer sat at 935 (cached). Recovery: renderer killed →
  new WebView in 2 s. App process killed → START_STICKY restart in about 1 s.
  Reinstall and reboot (UI never opened) → back on their own.
- **S2, storage.** sqlite-wasm on OPFS (SAH pool VFS, synchronous API in the
  worker). The renderer was killed 13 times while 2-statement transactions
  ran every 20 ms; all 13 times `integrity_check` passed and the
  rows-vs-counter invariant held, over 3,264 transactions. Data also
  survived a reinstall.
- **S3, SDK.** `@arkade-os/sdk` 0.5.11, configured as `initArkWallet` does,
  booted in the worker against a mainnet arkd with a throwaway key: getInfo,
  `Wallet.create`, address, balance, vtxos, `script/subscribe`, and the SSE
  stream.
- **Phone, overnight (Q-OEM, Q-BATTERY).** 11 h with the app swiped away
  and the screen off, a request every 2 min to both relays: 330/330
  answered, p50 1.49 s, p95 1.9 s, max 3.2 s. One process the whole night:
  no restart, no renderer death. The phone sat in deep Doze for 5.4 h of
  that, and the 162 requests sent then did no worse (p50 1.59 s, max 3.2 s).
  The app was battery-exempt (the emulator showed exemption isn't what keeps
  it answering). Reboot, unlock only: the service was up 2 minutes after
  the kernel and caught a request sent 14 s before the worker existed.
  batterystats charges the app 20.3 mAh for the 12 h (0.46 % of the
  battery): 7.8 min of CPU, 5.4 MB in and 5.3 MB out over Wi-Fi. Deep-idle
  drain was 2.1 %/h that night, against 1.7–2.7 %/h on the eight nights
  before without the app. Timers slip, events don't (§8.5).
- **Phone, quiet run (D-WS).** 31 h carried as usual, one request per
  30 min, each to one relay in turn, so each socket sat idle an hour
  between requests: 63/63 answered, p50 2.6 s, max 4.6 s. The extra second
  over the overnight run is the idle radio waking. Six Wi-Fi ↔ cellular
  handoffs. At every one, Chromium closed both sockets within 2 s of the
  network change, and the subscriptions were back 6 s later. Sockets stayed
  healthy on cellular for 2.6 h, 1.1 h and 5.5 h (11 requests in the last
  stretch). A WebView update (158.0.8127.51 → .92) killed the app;
  START_STICKY had it back in 2 s with the DB intact. Battery while out,
  mostly on cellular: 6 mAh in 6.3 h, with the radio woken 76 times.

**Not proven yet:**

- Other OEMs' killers (**Q-OEM**). Samsung passed 2 days.
- Power-loss durability (**Q-POWER**, §5.3).
- Storage eviction (**Q-STORE**, §5.3).
- Battery cost (**Q-BATTERY**).

## 4. Architecture

```
Desktop / server (unchanged runtime)         Android (one app process + one renderer process)
┌───────────────────────────────┐           ┌──────────────────────────────────────────────────┐
│ bun  src/host/bun.ts          │           │ HostService (FGS specialUse, START_STICKY)       │
│   Platform{bun:sqlite, fs     │           │  ├─ LoopbackServer 127.0.0.1:<eph>  ◄─── Activity│
│            config, signals}   │           │  │     token cookie, HTTP/1.1, chunked │   WebView │
│   core = createBridge(p)      │           │  │          ▲ WebMessagePort           │   (UI)    │
│   Bun.serve({fetch: core.fetch})◄─ browser│  └─ WebView(appContext, renderer IMPORTANT)        │
└───────────────────────────────┘           │       host.html ──► module Worker:                │
                                            │         src/host/worker.ts                       │
                                            │           Platform{WasmDb on OPFS, port ingress}  │
                                            │           core = createBridge(p)   (same code)    │
                                            └──────────────────────────────────────────────────┘
```

### 4.1 The core's contract

The core becomes a library with one entry point; both hosts are thin.

```ts
// src/core.ts
export async function createBridge(p: Platform): Promise<Bridge>

export interface Bridge {
  fetch(req: Request): Promise<Response> // every UI route, incl. /events SSE
  stop(): Promise<void>                   // today's shutdown() minus process.exit
}

export interface Platform {
  openDb(): Db                            // sync; migrations stay in the core
  overrides: ConfigOverrides | null       // today's data/config.json, parsed by the host
  http: { bind: string; port: number }    // what the CSRF/Host guards compare against
  WebSocket: typeof WebSocket             // §7.2
  notify?(n: { title: string; body: string }): void // OS notification; desktop: absent
}
```

`src/index.ts` today mixes the two halves. The boot sequence (`bootReady`,
the degraded mode, the services) moves into `createBridge`. What stays on the
Bun side:

- `loadConfig`'s file discovery (`src/config.ts:31`, `import.meta.dir` in
  `src/defaults.ts:13`),
- `Bun.serve`,
- signals and `process.exit` (`src/index.ts:780-806`).

`readServerOverrides()` stays core but reads `p.overrides` instead of the
disk.

### 4.2 Everything that is not portable today (full list, 2026-12-04)

| site | what | fix |
|---|---|---|
| `src/web/server.ts:336` | `Bun.serve({ routes })`, `req.params` | portable router (§6.1); Bun gets `fetch: core.fetch` |
| 36 files | `import { Database } from 'bun:sqlite'` | `import type { Db }` (§5.1); Bun's class satisfies it |
| `src/db.ts:444` | `mkdirSync`, WAL/sync pragmas | `p.openDb()`; pragmas per host (§5.2) |
| `src/config.ts`, `src/defaults.ts:13` | `node:fs`, `node:path`, `process.cwd`, `import.meta.dir` | Bun host only |
| `src/clink/zap.ts:19` | `createHash('sha256')` | `@noble/hashes/sha2` (already a dependency) |
| `packages/arkswap-core/src/script.ts:1` | `createHash('ripemd160')` | `@noble/hashes/legacy` — arkswapd shares this file, and the change is byte-identical for it |
| `packages/arkswap-core/src/chain/bitcoind.ts:51` | `Buffer.from(...).toString('base64')` | `btoa`; only arkswapd calls it, but `index.ts:20` re-exports it into the worker graph |
| `packages/arkswap-core/src/polyfills.ts:17` | `eventsource` package | already guarded by `if (!g.EventSource)`; workers have EventSource |
| `src/nostr/ping_ws.ts` | Bun WebSocket `ping()` | §7.2 |
| `src/index.ts:760-806` | `process.on`, `process.exit` | Bun host only |

Nothing else in `src/` or `packages/arkswap-core/src` uses Bun- or
Node-only APIs. Searched for: `Bun.*`, `node:*`, `Buffer`, `require(`,
`__dirname`, `import.meta.*`, `process.*`. The scripts under `scripts/` are
desktop CLIs and stay Bun.

**Guard rail:** the worker bundle is built with `bun build --target browser`
and must not contain `node:` imports. The build step greps the output and
fails if it finds any, so a future core change that reaches for `node:fs`
breaks CI, not the phone.

## 5. Storage

### 5.1 `Db` — the bun:sqlite subset the core uses

The core types its handle as `Db`, an interface listing exactly what the
code calls:

- `query(sql)` → statement with `.get/.all/.run/.values`,
- `exec`,
- `run`,
- `transaction(fn)` (returns a callable),
- `close`.

On Bun, `Database` satisfies `Db` structurally, so the desktop keeps the
same driver and the same behavior. On Android, `WasmDb` implements `Db` over
sqlite-wasm's oo1 API, which is synchronous like bun:sqlite. No `await`
enters a single money path.

The adapter must reproduce bun:sqlite's observable semantics:

| behavior | bun:sqlite | WasmDb requirement |
|---|---|---|
| `.get()` with no row | `null` | `null` (sqlite-wasm returns `undefined`; normalize) |
| `.run()` result | `{ changes, lastInsertRowid }` | same; 8 call sites read `.changes` / `.lastInsertRowid` |
| `transaction(fn)` | returns a function; nested calls become SAVEPOINTs | same, savepoints included |
| INTEGER columns | `number` (no `safeIntegers`) | `number`. A value beyond 2^53 **throws** instead of rounding silently. Unreachable for sats (21e14 < 2^53); msat totals above ~90k BTC would be the first to diverge, and those fail loudly |
| BLOB | `Uint8Array` | `Uint8Array` |
| binds | positional only; no `$name` binds anywhere in `src/` | positional only; an object bind throws, keeping the surface small |
| `query()` caching | caches per SQL string | cache per SQL string, finalize all on `close()` |

**Proof of sameness, not a promise of it.** `test/helpers/db.ts:13`
(`openTempDb`) is the one place unit and integration tests open a database
(the five `new Database(':memory:')` tests get moved onto it). The suite runs
twice in CI: once on bun:sqlite, once on `WasmDb` in Bun with sqlite-wasm's
in-memory/default VFS. A semantic gap in the adapter shows up as a red test
on the same assertions that guard the desktop.

### 5.2 The Android database

- **VFS:** OPFS SAH pool, one pool directory, one connection. The core
  already opens exactly one handle (`src/index.ts:55`). The CLI scripts that
  open their own are desktop-only.
- **Journal:** `DELETE`. The spike ran in this mode. WAL on the OPFS VFSes
  is at best exclusive-lock-only, and we don't pursue it. With a rollback
  journal, `synchronous=NORMAL` leaves a small chance of corruption
  on power loss, so Android uses **`synchronous=FULL`**. Pragmas therefore
  belong to `p.openDb()`; migrations stay core.
- **Location:** the WebView profile inside the app's private storage
  (`app_webview/`). It is cleared by "Clear storage" or uninstall, not by
  "Clear cache". The manifest keeps `allowBackup="false"` so no cloud backup
  copies the nsec.

### 5.3 Durability questions

- **Q-POWER.** A kill keeps the kernel page cache; a dead battery doesn't.
  SQLite's guarantee rests on `xSync` → `FileSystemSyncAccessHandle.flush()`
  → `fsync`. Plan: read Chromium's flush path and confirm it calls fsync,
  then run one cold-cut test on the emulator. The emulator's disk cache
  policy limits how much that test proves, so the source check is the
  stronger evidence.
- **Q-STORE.** Can Chromium's quota manager evict a WebView origin's OPFS
  under disk pressure? Plan: call `navigator.storage.persist()` at boot and
  log the result, then check the WebView quota policy in source. Mitigation
  regardless of the answer: §5.4 export, plus a startup check that the
  account row exists whenever the host's own marker file says setup was
  completed. If storage vanished, the app says so loudly instead of
  re-offering `/setup` as a fresh install.

### 5.4 Export, import, recovery (core routes)

On desktop the database is a file the operator can copy; on Android it is
not reachable. The following are core routes, so both hosts get them:

- **Export:** serialize the DB (`sqlite3_js_db_export` / pool `exportFile`;
  Bun: the file bytes) as a download. The Android host turns the download
  into a share-sheet or SAF save.
- **Import at `/setup`:** restore a DB taken from another host. Since it is
  a key migration, it is subject to §8.4.
- **Recovery views:** `show-nsec` and `show-btc-key` become confirm-gated
  pages. The scripts and the routes call one shared function; the formatting
  logic is not copied.

**Key at rest:** same as desktop — plaintext in the app-private DB.
Keystore wrapping is deferred. It would put asynchronous, Kotlin-side
crypto on the key path and buys nothing against the threat model the desktop
already accepts (device compromise is out of scope).

## 6. HTTP ingress — how the UI reaches the core

### 6.1 One router for both hosts

The routes table at `src/web/server.ts:343` stays as it is. A ~60-line
router turns it into `fetch(Request)`:

- method maps,
- `:param` segments into `req.params`,
- the 404 fallback from `:1611`,
- **Bun's precedence: a static route beats a param route of the same
  shape.** This is load-bearing here: `/exit/dest/verify` and
  `/exit/dest/clear` have the same shape as `/exit/:txid/:vout`, and
  `/connections/new` as `/connections/:id`.

A unit test walks every key in the table and asserts the matched handler for
both the static and the param case.

Bun then runs `Bun.serve({ fetch: core.fetch })`. The desktop dispatches
through the same router the phone does, so the router is exercised every
day.

### 6.2 Android transport: loopback HTTP → WebMessagePort → worker

- `LoopbackServer` (Kotlin, in the service) listens on `127.0.0.1` on an
  ephemeral port. It speaks just enough HTTP/1.1 for one local client:
  content-length bodies, chunked responses, keep-alive.
- Each request travels to the worker as head (method, URL, headers) plus a
  body `ArrayBuffer`. It goes over a `WebMessagePort`: Kotlin creates the
  channel and posts one end to the page, and the page transfers it to the
  worker.
- The worker builds a `Request`, calls `core.fetch`, and streams the
  response head and body chunks back. The `/events` SSE is just a long body.
- The core is unaware of any of this; Kotlin knows nothing about routes.

Authentication is required because any app on the device can connect to a
loopback port:

- On every service start the service mints a random token.
- The Activity sets it as an `HttpOnly; SameSite=Strict` cookie through
  `CookieManager` before `loadUrl`.
- `LoopbackServer` answers 403 to anything without the cookie, before
  forwarding.
- The core's own guards still apply on top: loopback `Host`, and the Origin
  port must equal `p.http.port`, which the host sets to the ephemeral port
  (`src/web/server.ts:234-244`).

Rejected alternatives:

- `shouldInterceptRequest` in the UI WebView: it has no request bodies, so
  every POST form breaks.
- A Service Worker plus BroadcastChannel: the SW lifetime fights the
  long-lived `/events` stream.
- Letting the UI navigate the core's own page: a dedicated worker dies with
  its document.

**Spike S4, before building on this:**

- Is a native-created port transferable to a worker? Fallback: the page
  relays messages — one hop, same code.
- SSE through the pipe for an hour.
- A 1 MB POST.
- Ten concurrent requests.
- A cold Activity open while the core is still booting (`/setup` and
  degraded pages must render).

## 7. Network inside the worker

### 7.1 Outbound HTTP and CORS

The worker's origin is `https://appassets.androidplatform.net`, so every
cross-origin fetch needs CORS. The bridge does no LNURL — the CLINK offer is
Nostr-native — so the set of servers is small:

| server | today | needed |
|---|---|---|
| any stock arkd | sends `ACAO: *` itself (`arkd internal/interface/grpc/service.go:703,710`) | nothing |
| our `ark.` | VPS nginx hides arkd's header and pins the retired `wallet.` origin | **ops:** drop the override (back to arkd's `*`) |
| arkswapd (`swap.`) | no CORS | **code:** `ACAO: *` in arkswapd. It's a public, credential-less API, so a wildcard has nothing ambient to expose |
| esplora (mempool.space) | `ACAO: *` | nothing |
| an operator-pinned ASP/esplora | their policy | documented requirement; `/setup` surfaces a CORS failure as such, not as "server down" |

Both ops items are production changes and are done only with the user's
go-ahead (P3).

### 7.2 WebSockets and liveness — D-WS

Nostr relays and arkswapd's push ws need no CORS. **Liveness differs between
hosts:**

- Bun's WebSocket has `ping()`. `PingableWebSocket` (`src/nostr/ping_ws.ts`)
  makes nostr-tools send protocol pings, which matters because one relay
  stopped answering EOSE.
- A browser WebSocket has no ping API. In the worker, nostr-tools falls back
  to REQ/EOSE probes. That reopens the non-EOSE-relay failure, and the SDK's
  SSE and arkswapd's ws have no probe at all.
- On mobile, NAT, handoffs and radio sleep can leave a socket half-open. A
  half-open socket never fires `onclose`, and our recovery (`persistent_sub`
  + relay gate) keys on `onclose`.

The two options were:

- **(a)** Keep the browser WebSocket and accept the REQ/EOSE fallback.
- **(b)** A host-provided WebSocket: OkHttp with `pingInterval` (Amber's
  90 s), handed to the worker as a `WebSocket`-shaped class over the port.

**Decided (2026-12-06): (a).** The phone data (§3) settled it.

- The common mobile case, a network handoff, didn't leave a half-open
  socket once. Chromium closes every socket on a default-network change, so
  `onclose` fires and `persistent_sub` plus the relay gate recover on their
  own. That happened at 6 of 6 handoffs.
- Idle sockets on a carrier network survived hours (5.5 h, two relays) with
  no client-side liveness at all. The spike ran without `enablePing`.

So no host WebSocket. The core keeps `enablePing: true` on both hosts. In
the worker that becomes nostr-tools' dummy-REQ/EOSE probe every 29 s per
relay. It catches what's left: a path that dies without a network change.
The probe's battery cost is measured with the real core in P5. If it is too
costly, the fix is the probe interval, as one value for both hosts, not a
platform fork. Relays that don't answer EOSE stay out of the defaults.
(b) is not built.

The SDK's SSE still gets an idle-read watchdog. That is core code: no bytes
for N minutes → abort, and let the SDK reconnect. arkswapd's push ws needs
nothing. It is only an accelerator, and the 30 s reconciler is the backstop.

### 7.3 Network changes

Nothing to add. Chromium already closes the sockets when the default
network changes, and the core's existing recovery takes it from there. In
the quiet run the subscriptions were back 6 s after each handoff. The gate
was at its first 5 s step, because a connection that holds 60 s resets the
count. An earlier draft had the host forward `NetworkCallback` as a hint to
reset the backoff. Dropped: the data shows no wait for it to shorten. The
relay gate's anti-hammering rule (the reason for the 2026-10 IP blocks)
stays core and unchanged.

## 8. Lifecycle

### 8.1 Android residency recipe (as proven in the spike)

- `foregroundServiceType="specialUse"`:
  - `dataSync` has Android 15's 6-hours-per-24 cap, and Android 15 bars it
    from starting at BOOT_COMPLETED.
  - `specialUse` has neither restriction.
- `START_STICKY`; `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED` receivers.
- A battery-exemption request (Doze doesn't need it, since FGS processes keep
  network; it's insurance against OEM killers).
- The WebView is created from the application context with
  `setRendererPriorityPolicy(IMPORTANT, false)`.
- `onRenderProcessGone` → `true` and recreate.
- An ongoing low-importance notification, required for an FGS. It shows
  liveness only, never amounts.

### 8.2 Kills are routine

Android ends processes with SIGKILL and no teardown, far more often than a
desktop does. That is already the core's design assumption on money paths:

- pending rows (`LnSendUnresolved`),
- `reconcileAtomicSendRows` at boot (M1),
- the receive VHTLC vaulted before the preimage leaves,
- the `exit_ops` table.

Android raises the frequency, not the requirement.

Added test: a **kill-storm drill** on regtest — the existing atomic drills
with `kill -9` injected at random points, and every invariant checked after
each restart. Graceful stop (`onDestroy`) sends `shutdown` over the port;
`core.stop()` gets a deadline, and a missed deadline is just another kill.

### 8.3 Reboot

On a device with a lock-screen PIN, BOOT_COMPLETED arrives after the first
unlock, because app data is credential-encrypted. Accepted. Direct boot is
not attempted: the nsec must not move to device-encrypted storage.

### 8.4 One live instance per key

Two hosts on one nsec both answer NWC and both refresh, which means racing
settlements and double-answered requests. Rule: one live instance per key;
the UI says so on the export and import screens. Migrating = export → import
→ stop the old. No cross-device lease protocol; this is the operator's
responsibility, like running two copies today.

### 8.5 Timers slip, events don't

Nothing holds a wake lock, so in deep Doze the CPU sleeps between network
wake-ups and a JS timer fires at the next wake. On the phone, the spike's
30 s beat ran 30–69 s apart (973 beats in 11 h out of 1,320 scheduled),
while every request was answered in under 3.3 s. The core's periodic work
(the 30 s swap reconciler, the 60 s boarding watcher, the SDK's polls,
auto-refresh) must already treat its interval as "at least". The core
needs no change for this. Nothing time-critical runs on a minute scale:
swap windows are hours and blocks. A wake lock or exact alarm is not
added for timers.

## 9. Desktop

The runtime is unchanged: Bun plus the browser on loopback. The only
visible change is the indirection (`createBridge` + router). Desktop
packaging (tray, autostart, single binary) is outside this epic and needs no
core change.

## 10. Build and distribution

- One repo, one `node_modules`. The single-instance `overrides` for the
  SDK's crypto pins apply to the worker bundle too, because it is built from
  the same tree.
- `bun build src/host/worker.ts --target browser` produces the bundle, plus
  `sqlite3.wasm`, into the app's assets. The no-`node:` grep guard (§4.2)
  runs here.
- `android/` holds the Gradle project; the Kotlin is ~4 files
  (`HostService`, `LoopbackServer`, `MainActivity`, `BootReceiver`).
- Distribution: signed APK sideload first, then zapstore (as cliprelay
  ships). Google Play would need a `specialUse` justification review
  (**Q-POLICY**), and is not a goal.

## 11. Plan

Each phase ends green or the epic stops there.

| phase | work | exit criteria |
|---|---|---|
| **P0** split, no behavior change | `Db` type, `Platform`, `createBridge`, router + table test, noble hashes, `btoa`, config/fs/signals into `src/host/bun.ts` | typecheck; unit + integration green; regtest drills green; operator bridge redeployed and indistinguishable |
| **P1** WasmDb | adapter + dual-run suite | full suite green on both drivers |
| **P2** S4 + Android host | transport spike, then worker host, Kotlin host, token, export download | on the emulator against a regtest stack: `/setup`, dashboard, live SSE, NWC `get_info` / `make_invoice` / `pay_invoice`, exit page renders |
| **P3** ops | arkswapd CORS (code), `ark.` nginx override removal (VPS) — **user approval** | WebView origin reaches both |
| **P4** durability | Q-POWER, Q-STORE answers; import/recovery views; kill-storm drill; SSE idle-read watchdog (§7.2) | drill green; decisions recorded here |
| **P5** soak | user's phone, mainnet, small amounts, a week | no missed NWC/CLINK request attributable to the host; battery cost recorded |

## 12. Risks and open questions

- **Q-OEM** — Samsung or other OEM "sleeping apps" kill or freeze a FGS app.
  Samsung S22+ / One UI 8: no kill or freeze in 11 h swiped away, through
  5.4 h of deep Doze, battery-exempt (§3). Other OEMs are untested. If one
  hits it: guide the user to exempt the app. A design change can't fix an
  OEM that ignores the platform contract.
- **D-WS** — half-open sockets on mobile. Decided (a), with no host
  WebSocket (§7.2).
- **Q-POWER / Q-STORE** — §5.3.
- **Q-BATTERY** — always-on sockets (2–4 relays, arkd SSE, arkswapd ws). Amber
  carries a similar load. The spike's load (2 relays, 330 requests, a DB
  write every 30 s) cost 20.3 mAh in 12 h, inside night-to-night noise, and
  6 mAh in 6.3 h out on cellular (§3). The real core adds the SSE, the ws,
  more relays and the 29 s probes (§7.2). Re-measure in P5.
- **Q-POLICY** — Play `specialUse` review. Irrelevant for sideload or
  zapstore.
- **WebView updates** — a WebView package update kills the app process;
  START_STICKY brings it back (same path as a kill). Seen on the phone:
  back 2 s after the update. The WebView version is
  outside our control: the floor is Chrome ≥ 102 for sync access handles,
  and the host refuses to start the core below it with a clear message.
- **Accepted limits** (same as an offline desktop bridge):
  - A phone with no network misses ephemeral NWC/CLINK requests. Relays
    don't keep kinds 20000–29999, except briefly on some (nos.lol held one
    14 s for the rebooting phone). Clients retry or time out.
  - An LN receive needs the device reachable within the swap's timing
    window (PROTOCOL.md R-rules). Being resident is exactly what makes that
    hold.
  - After a reboot, nothing runs until the first unlock.
