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

- **S4, transport** (emulator, WebView 133, 2026-12-06; the P2 host is
  built on what it showed, §6.2).
  - A port Kotlin created moves into the worker with a plain transfer, so
    the page relays nothing. The relay fallback stays in for WebViews that
    refuse.
  - `Host` and `Origin` reach the core as the browser sent them, which the
    CSRF and DNS-rebinding guards need. A `Request` built in script drops
    both (forbidden headers), so the ingress puts the received headers back.
  - A 1 MB POST took 35 ms, byte for byte; form bodies, HEAD and a 303 with
    a relative `Location` behaved.
  - Ten concurrent requests: the pipe started all ten within 2 ms. The
    browser itself opens at most six connections per host, and an open SSE
    holds one, so ten fetches from one page ran in two waves. A
    server-rendered page never comes near that.
  - No cookie or a wrong one: 403 before anything reaches the worker.
  - One SSE connection stayed up for 23.6 h, with the UI in the
    foreground and the screen kept on: opened once, 0 errors, 8,249
    events. That is 4.6 h of the emulator actually running, including an
    unbroken stretch of 2 h 18 min. While the emulator ran, every 5 min
    brought exactly 150 events (one per 2 s). Every gap matches the Mac's
    idle sleep pausing the whole emulator, and the engine's own log has
    the same holes. After each one the stream carried on without
    reconnecting. An earlier run had sent the UI to the background, and
    there the page itself was throttled (a 61 s gap), then frozen; the
    stream stayed open in the worker the whole time.
  - A cold open while the core booted showed the host's "Starting the
    wallet engine…" page, refreshing each second, then the core's page.
  - **One renderer process serves every WebView in the app**, the UI's
    included. Killing it took down both views. Both came back: the service
    rebuilt its view in 2 s, and the UI made a new one and reloaded. A
    request made meanwhile waited for the pipe and was served. An
    unhandled `onRenderProcessGone` in the UI view would have killed the
    app process, engine and all (§8.1).

**Not proven yet:**

- Other OEMs' killers (**Q-OEM**). Samsung passed 2 days.
- Power-loss durability (**Q-POWER**, §5.3).
- Storage eviction (**Q-STORE**, §5.3).
- Battery cost (**Q-BATTERY**).

## 4. Architecture

```
Desktop / server (unchanged runtime)         Android (one app process + one renderer process)
┌───────────────────────────────┐           ┌──────────────────────────────────────────────────┐
│ bun  src/index.ts             │           │ HostService (FGS specialUse, START_STICKY)       │
│   Platform{bun:sqlite file,   │           │  ├─ LoopbackServer 127.0.0.1:<eph>  ◄─── Activity│
│        config.json, signals}  │           │  │     token cookie, HTTP/1.1, chunked │   WebView │
│   core = createBridge(p)      │           │  │          ▲ WebMessagePort           │   (UI)    │
│   Bun.serve({fetch: core.fetch})◄─ browser│  └─ WebView(appContext, renderer IMPORTANT)        │
└───────────────────────────────┘           │       host.html ──► module Worker:                │
                                            │         src/host/worker.ts                       │
                                            │           Platform{WasmDb on OPFS, port ingress}  │
                                            │           core = createBridge(p)   (same code)    │
                                            └──────────────────────────────────────────────────┘
```

The Android host's files (P2):

- `src/host/worker.ts`: the worker entry. It opens WasmDb on the SAH pool,
  builds the `Platform` and serves the port. Until `createBridge` resolves
  it answers with a "Starting…" page.
- `src/host/port_ingress.ts`: the port ↔ `Request`/`Response` framing
  (§6.2), unit-tested against a `MessageChannel` that plays Kotlin.
- `src/host/worker_page.ts`: the service page's script. It starts the
  worker, hands it the init with the port, and forwards log lines.
- `android/`: the Gradle project — `HostService`, `LoopbackServer`,
  `MainActivity`, `BootReceiver`, `HostLog`. `android/build.sh` bundles
  the two scripts and `sqlite3.wasm` into the assets and builds the APK.

### 4.1 The core's contract

The core is a library with one entry point; both hosts are thin. As built
in P0:

```ts
// src/core.ts
export async function createBridge(p: Platform): Promise<Bridge>

export interface Bridge {
  fetch(req: Request): Response | Promise<Response> // every UI route, incl. /events SSE
  stop(): Promise<void>  // the old shutdown() minus web.stop and process.exit
}

export interface Platform {
  config: Config                   // resolved by the host: configFrom(overrides)
  readOverrides(): ConfigOverrides // the override file as it reads right now
  openDb(): Db                     // sync, host pragmas set; createBridge runs initSchema
  WebSocket: typeof WebSocket      // §7.2; desktop: PingableWebSocket
}
```

`Config` carries what the core reads: network, Ark server, esplora, relays,
and `httpBind`/`httpPort` for the CSRF/Host guards. It has no `dbPath`; a
file path means something only to the desktop host, whose `BunConfig` adds
it. `readOverrides()` is a function, not a value: before the split the
desktop re-read data/config.json on every `/setup` render and every boot
attempt, and it still does. After boot only the server pins are taken from
it (`serverOverridesFrom`: `arkServerUrl` + the `lightning` block).

A `notify?` hook for OS notifications is left for when a host needs one;
the NIP-17 self-DM path needs nothing from the host.

The desktop host is `src/index.ts` (the Dockerfile and package scripts keep
their entry point) plus three files:

- `src/host/bun_config.ts` — data/config.json discovery (cwd, then the repo
  root), `dbPath` resolved against the file's directory;
- `src/host/bun_db.ts` — `openBunDb` (mkdir, WAL, `synchronous=NORMAL`);
  `openDatabase` adds `initSchema` for tests and scripts;
- `src/host/bun_web.ts` — `Bun.serve({ fetch })` with `idleTimeout: 30`;
  `startWebServer` puts the web app alone behind it for the HTTP tests.

`src/index.ts` prints the banner, calls `createBridge`, and starts
`Bun.serve` only after it resolves, so the web server still comes up after
the first boot attempt, as before. On SIGINT/SIGTERM it stops the server,
then the bridge, then exits.

### 4.2 Everything that was not portable (inventory 2026-12-04, fixed in P0)

| site | what | fix (P0) |
|---|---|---|
| `src/web/server.ts` | `Bun.serve({ routes })`, `req.params` | `createWebApp` → portable router (§6.1); Bun serves its `fetch` |
| `src/web/server.ts` | `Response.redirect(path, 303)` ×17 | `seeOther(path)`: a relative `Location`, as written. The spec resolves `Response.redirect`'s URL against the current base; in the worker that is the worker script's origin, which would send the browser off the loopback UI. Found during P0, not in the first inventory |
| 36 files | `import { Database } from 'bun:sqlite'` | `import type { Db }` (§5.1); Bun's class satisfies it, checked at compile time in `src/host/bun_db.ts` |
| `src/db.ts` | `mkdirSync`, WAL/sync pragmas | `src/host/bun_db.ts`; the schema (`initSchema`) stays core |
| `src/config.ts`, `src/defaults.ts` | `node:fs`, `node:path`, `process.cwd`, `import.meta.dir` | `src/host/bun_config.ts`; the core keeps `configFrom` and `serverOverridesFrom` |
| `src/clink/zap.ts` | `createHash('sha256')` | `@noble/hashes/sha2.js` |
| `packages/arkswap-core/src/script.ts` | `createHash('ripemd160')` | `@noble/hashes/legacy.js`. arkswapd shares this file; the output is byte-identical |
| `packages/arkswap-core/src/chain/bitcoind.ts` | `Buffer.from(...).toString('base64')` | `@scure/base` base64 over UTF-8 bytes (`btoa` alone throws on a non-Latin-1 password); byte-identical to `Buffer`, lone surrogates included |
| `packages/arkswap-core/src/polyfills.ts` | `eventsource` package | unchanged: guarded by `if (!g.EventSource)`, and workers have EventSource |
| `src/nostr/ping_ws.ts` | Bun WebSocket `ping()` | the desktop host passes it as `Platform.WebSocket`; the worker passes the browser's (§7.2) |
| `src/index.ts` | `process.on`, `process.exit` | stays in `src/index.ts`, now the Bun host |

The scripts under `scripts/` are desktop CLIs and stay Bun; they import
`src/host/bun_config.ts` and `src/host/bun_db.ts` directly.

**Guard rail:** `test/unit/core_portable.test.ts` bundles `src/core.ts` with
`Bun.build({ target: 'browser' })`. It fails on any `node:`, `bun:` or bare
Node builtin the graph reaches, and names the importing file. It hooks
module resolution instead of grepping the output. A browser build rejects
`bun:*` by itself, but it silently swaps `node:crypto` for
crypto-browserify (~900 KB) and `node:fs` for an empty stub, which leaves
nothing in the output to grep.

## 5. Storage

### 5.1 `Db` — the bun:sqlite subset the core uses

The core types its handle as `Db`, an interface listing exactly what the
code calls:

- `query(sql)` → statement with `.get/.all/.run`,
- `exec` (runs every statement in the string, no binds),
- `transaction(fn)` (returns a callable),
- `close`.

bun:sqlite's `Database.run` is not in the contract. Its signature does not
fit a structural subset, and its one caller now uses `exec`, which is the
same call in bun:sqlite.

On Bun, `Database` satisfies `Db` structurally, so the desktop keeps the
same driver and the same behavior. On Android, `WasmDb`
(`src/host/wasm_db.ts`, P1) implements `Db` over sqlite-wasm, which is
synchronous like bun:sqlite. No `await` enters a single money path. oo1
prepares and finalizes the statements; binding, stepping and reading go
through the C API, because oo1's own wrappers differ from bun:sqlite exactly
where it matters (rows marked † below).

What it reproduces, each row checked against bun:sqlite by
`test/unit/wasm_db.test.ts`:

| behavior | bun:sqlite (observed, Bun 1.4.4) | WasmDb |
|---|---|---|
| `.get()` with no row | `null` | same |
| number binds † | a safe integer binds INTEGER; anything else (2^53, 1e20, `-0`) binds REAL | same. oo1 binds every integral number as INTEGER: 1e20 wraps to 7766279631452241920 |
| other binds | `boolean` → 0/1, `bigint` → INTEGER (wrapped to 64 bits), `undefined` → NULL, empty `Uint8Array` → zero-length BLOB | same |
| value count | no values → params stay NULL; a wrong count throws `SQLite query expected N values, received M`; values persist to a later bare call | same |
| `.run()` result † | `changes` is `sqlite3_changes()` only if the statement changed something: 0 for a SELECT or DDL after an UPDATE; trigger and cascade rows not added | same (oo1 has no `run`; `sqlite3_changes()` alone would carry the UPDATE's count) |
| errors † | `SQLiteError`: message = `sqlite3_errmsg`, `code` = extended name, `errno`; nothing on the console; the statement is reusable | same. oo1 prefixes the message, warns on every failed step, and its reset rethrows |
| `transaction(fn)` | BEGIN/COMMIT, a savepoint when nested, undo on throw; an async fn commits at its first await | same |
| `query()` | cached per SQL string; only the first statement of the string is prepared | same; `close()` finalizes all |
| use after close | `query` → `RangeError: Cannot use a closed database`; a held statement → `Error: Database has closed` | same |
| INTEGER beyond 2^53 | rounds | **throws** — the one deliberate difference. Unreachable for sats (21e14 < 2^53); msat totals above ~90k BTC would be the first to diverge, and those fail loudly |
| object/array bind | named or positional bindings | **throws** `TypeError`: the contract is positional values; `src/` has no named binds |

Two sqlite-wasm quirks the adapter routes around: `sqlite3_bind_text`'s own
string path fails ("pMem is not defined", so strings are allocated the way
oo1 does it), and `sqlite3_bind_null` returns `undefined`.

**Proof of sameness, not a promise of it.** `test/helpers/db.ts` is the one
place unit and integration tests open a database: `openTempDb()` (schema
applied, plus `reopen()` for restart tests) and `openMemoryDb()` (empty; the
five `new Database(':memory:')` tests moved onto it). `bun run test` runs the
suite on bun:sqlite with a temp file; `bun run test:wasm`
(`BRIDGE_TEST_DB=wasm`) runs the same files on `WasmDb` in memory. P1 result:
both green (799 and 800 pass). The two runs differ by one test, the WAL check,
which is the desktop host's pragma and skipped on wasm. Breaking the number
binding, the change count, savepoints or bind persistence in the adapter
each turns `test/unit/wasm_db.test.ts` red.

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
  copies the nsec. Since Android 12 that flag no longer stops a
  device-to-device transfer, so `dataExtractionRules` excludes every domain
  from both. Moving the wallet is the export (§5.4).

### 5.3 Durability questions

- **Q-POWER — answered (P4, 2026-12-07): a committed transaction survives
  a power cut.** A kill keeps the kernel page cache; a dead battery doesn't,
  so the question was whether a commit reaches the disk.
  - The SAH pool syncs on every write path SQLite relies on. `xSync` calls
    `sah.flush()`. A DELETE-journal commit is the journal's deletion:
    `xDelete` rewrites that slot's header (`setAssociatedPath(sah, "")`)
    and flushes it. Pool files are pre-allocated, so no directory sync is
    needed.
  - Chromium: `FileSystemSyncAccessHandle::flush` →
    `FileSystemAccessRegularFileDelegate::Flush` → `base::File::Flush`,
    which is `fdatasync(fd)` on Android (`base/files/file_posix.cc`). The
    renderer's seccomp policy allows it: Android's baseline
    (`baseline_policy_android.cc`) lists `fdatasync` and `fsync`, which the
    generic file-access set does not.
  - Emulator cold cut, 4 rounds. The spike wrote back-to-back transactions
    (`synchronous=FULL`) and reported each commit to a witness on the Mac;
    then `echo b > /proc/sysrq-trigger` reset the device with no sync.
    Last acknowledged commit → rows after reboot: 18,171 → 18,171;
    77,071 → 77,071; 98,691 → 98,692 (the last ack was lost in flight);
    119,936 → 119,936. `integrity_check` ok every time. The spike's own
    unsynced log lost its tail and gained NUL blocks each round, so the
    page cache really was dropped.
- **Q-STORE — answered (P4, 2026-12-07): the storage can be evicted, rarely;
  the app notices and says so.**
  - WebView can't make it persistent. `AwPermissionManager` answers
    `PERSISTENT_STORAGE` with DENIED, so `navigator.storage.persist()`
    resolves false. The service page logs it at every start: on the
    emulator, `persist=false … quota=5957 MB`.
    `AwBrowserContext::GetSpecialStoragePolicy` returns null, so no origin
    is exempt.
  - WebView takes Chromium's default quota settings: the pool is 80% of
    the disk; `should_remain_available` = min(2 GB, 10% of the disk);
    `must_remain_available` = min(1 GB, 1%). A few minutes after start, and
    periodically after that, the evictor removes least-recently-used
    best-effort buckets when usage passes 70% of the pool (not reachable
    with a few-MB database) or when free disk falls below
    `should_remain_available`, subject to a shortage allowance
    (`kDiskSpaceShortageAllowanceRatio` = 0.5). So a phone close to full
    can lose the wallet's database.
  - The guard: the service keeps its own record of the account,
    `files/account.json` (an `AtomicFile`, outside the WebView's storage).
    The worker reports the npub whenever the storage gains an account;
    the next start hands it back to the core as `Platform.knownAccount`.
    If it is set and the database holds no account, the core logs
    `STORAGE LOST` and `/setup` offers only a restore: it explains that the
    funds belong to the key, takes a Backup-tab file, and refuses a new
    wallet (409). Starting over on purpose is Android's "Clear storage",
    which removes the record too.
  - Tested on the emulator: with the app stopped, its `File System`
    directory was deleted. The app came back on the storage-lost page,
    with no "Generate" button. A backup picked through the system file
    picker restored the wallet: 27 rows in 18 tables, ready mode, the same
    balance.

### 5.4 Export, import, recovery (core routes)

On desktop the database is a file the operator can copy; on Android it is
not reachable. The following are core routes, so both hosts get them:

- **Export (done in P2):** the Backup tab. `GET /backup` explains;
  `POST /backup/download` sends `Db.serialize()` (`sqlite3_js_db_export` /
  `Database.serialize()`) as an attachment. It is a POST behind the CSRF
  guard, because a GET link could be fired by any page the operator opens,
  dropping the key into their downloads folder. On Android, LoopbackServer
  takes any `Content-Disposition: attachment` response for itself: it
  keeps the body in a file, answers the WebView 204, and the Activity
  offers a SAF save (`ACTION_CREATE_DOCUMENT`), then deletes its copy. Kotlin
  still knows no route, only the header. A WebView can't save a download
  itself: it hands the app a URL to fetch again, which a POST can't be.
  This reverses one earlier stance. The nsec used to never reach the
  browser again after `/setup`; now it can leave inside this file, and
  the setup page, the FAQ and the README say so.
- **The WAL header (found in P1):** a desktop image is marked WAL in its
  header (bytes 18–19 = 2). Imported as is, it has no `-wal` file beside it
  and fails with "unable to open database file". The image itself is
  complete (`sqlite3_serialize` reads through the WAL), so every image that
  leaves a host (the export) or enters a wasm VFS goes through
  `asRollbackJournal()` (`src/db.ts`), which sets the two bytes as
  `PRAGMA journal_mode=DELETE` would. An exported file opens as it is
  in the sqlite3 CLI, in an in-memory deserialize, and on either host. `test/unit/wasm_db.test.ts` carries a
  WAL desktop database into the wasm host and back.
- **Import at `/setup` (done in P4):** `POST /setup/import`
  (`src/import.ts`), setup mode only, CSRF-guarded, multipart. The host opens
  the uploaded file in memory (`Platform.openImage`: `Database.deserialize` /
  `WasmDb.deserialize`, after `asRollbackJournal`). The image must pass
  `integrity_check`, take this build's migrations (a newer schema is
  refused) and hold an account. Then every table is copied row by row into
  the live database in one transaction, with foreign keys deferred. The
  schema has only INTEGER and TEXT columns, so a value copy is exact; an
  integer beyond 2^53, which bun:sqlite would round, refuses the import.
  The backup's own server pair goes with it and is checked as `/setup`
  checks one, with one difference: a server that doesn't answer doesn't
  block the import. A restore is what someone does when things are
  broken, and the wallet then boots degraded with the exit tab working. A
  server that answers wrong (another network, a mismatched pair) refuses
  it. The account then starts the way a restart does (`startAccount`:
  ready or degraded, never rolled back). The form needs a ticked "the old
  bridge is stopped for good" (§8.4). On Android, `<input type=file>`
  opens the system picker (`MainActivity.onShowFileChooser`).
- **Recovery views (done in P4):** the Backup tab's "Show the key".
  `POST /backup/key` (CSRF, a ticked "no one can see this screen",
  `no-store`) shows the nsec, or the same key as address + WIF + `tr()`
  descriptor. `src/recovery.ts` holds the derivation and the notes, and
  `scripts/show-nsec.ts` / `show-btc-key.ts` print the same through it.
  `show-btc-key` now uses the configured network instead of the mainnet
  default.

**Key at rest:** same as desktop — plaintext in the app-private DB.
Keystore wrapping is deferred. It would put asynchronous, Kotlin-side
crypto on the key path and buys nothing against the threat model the desktop
already accepts (device compromise is out of scope).

## 6. HTTP ingress — how the UI reaches the core

### 6.1 One router for both hosts

The routes table in `src/web/server.ts` (`createWebApp`) stays as it is.
A ~150-line router (`src/web/router.ts`) turns it into `fetch(Request)`:

- method maps,
- `:param` segments into `req.params`,
- the 404 fallback,
- **Bun's precedence: a static route beats a param route of the same
  shape.** This is load-bearing here: `/exit/dest/verify` and
  `/exit/dest/clear` have the same shape as `/exit/:txid/:vout`, and
  `/connections/new` as `/connections/:id`.

`test/unit/router.test.ts` does not restate Bun's rules. It runs the real
table through Bun's native `routes` and through the router side by side,
with probe handlers, and compares every answer:

- paths: each route with its params filled; each param filled with every
  literal at the same depth elsewhere (that is where precedence decides);
  encoded params (`%2F`, `%20`, UTF-8); trailing-slash, empty-segment and
  case variants;
- methods: GET, POST, HEAD, PUT, DELETE, OPTIONS.

Breaking HEAD→GET or the precedence order makes it fail. It also showed
these Bun behaviors, now written in `src/web/router.ts`'s header:

- matching is per method: `GET /exit/dest/verify` lands on
  `/exit/:txid/:vout`, because the static route only has POST;
- HEAD uses the GET handler;
- params are decoded per segment, and an empty segment never matches.

One difference stays. Bun's native router matched the raw request target;
the router matches the parsed URL's pathname. They differ only for
dot-segments, which browsers resolve before sending.

Bun then runs `Bun.serve({ fetch: core.fetch })`. The desktop dispatches
through the same router the phone does, so the router is exercised every
day.

### 6.2 Android transport: loopback HTTP → WebMessagePort → worker

- `LoopbackServer` (Kotlin, in the service) listens on `127.0.0.1` on an
  ephemeral port. It speaks just enough HTTP/1.1 for one local client:
  content-length bodies, chunked responses, keep-alive.
- Each request travels to the worker as head (method, URL, headers) plus a
  body `ArrayBuffer`. It goes over a `WebMessagePort`: Kotlin creates the
  channel on every page load and posts one end to the page with the init
  (`{t:'init', httpPort, overrides}`); the page transfers it to the
  worker.
- The worker builds a `Request`, calls `core.fetch`, and streams the
  response head and body chunks back. The `/events` SSE is just a long body.
- The core is unaware of any of this; Kotlin knows nothing about routes.

The frames (`src/host/port_ingress.ts`): control frames are JSON strings,
and body bytes are `ArrayBuffer`s with a 4-byte request id in front,
because a native port carries exactly those two kinds.

- Into the worker: `req`, the body if there is one, and `abort`.
- Out of the worker: `ready` once, then `head`, the chunks, and `end` or
  `error` per request.
- The host's own control rides the same pipe. `stop` comes from
  `onDestroy`: the core gets 3 s, Kotlin waits 4 s for `stopped`, and a
  miss is just a kill. Kotlin must wait off the main thread. A wait on it
  held the `stop` itself back, so every stop timed out. Waiting on a
  background thread, the core stopped in 15 ms. The teardown then runs
  on what that service instance owned. A restart in the meantime is a
  new instance: its worker retries the OPFS pool for up to 15 s while
  the old one lets go. On an immediate restart, the pool was already free
  when the new worker asked.

Two details came out of building it:

- **A quiet stream hides a page that left.** The core never pings
  `/events`, and a closed socket only shows when a write fails. So while
  a response is pending, LoopbackServer reads the socket every 5 s. A
  browser sends nothing on a connection while its response is still
  coming, so a read can only return EOF, meaning the page left. Kotlin
  then sends `abort`, and the core's stream is cancelled through
  `req.signal`.
- **Downloads** are captured by header (§5.4).

The UI's first request can arrive before the worker is ready. LoopbackServer
holds it up to 20 s waiting for `ready`, and then the worker host answers
until the core is up. If the WebView is older than Chrome 102, there is no
OPFS sync handle; the host starts no worker and answers 503 with the reason.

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

Spike S4 checked the transport before anything was built on it; its
results are in §3.

## 7. Network inside the worker

### 7.1 Outbound HTTP and CORS

The worker's origin is `https://appassets.androidplatform.net`, so every
cross-origin fetch needs CORS. The bridge does no LNURL — the CLINK offer is
Nostr-native — so the set of servers is small:

| server | today | needed |
|---|---|---|
| any stock arkd | sends `ACAO: *` itself (`arkd internal/interface/grpc/service.go:703,710`) | nothing |
| our `ark.` | VPS nginx hid arkd's header and pinned the retired `wallet.` origin | **done 2026-12-07:** override dropped; arkd's own `*` (and its `OPTIONS` answer) pass through |
| arkswapd (`swap.`) | no CORS | **done in code (P3):** `ACAO: *` on every response, `OPTIONS` preflight 204, max-age 2 h. It's a public, credential-less API, so a wildcard has nothing ambient to expose. Reaches `swap.` when the operator PC rebuilds arkswapd |
| esplora (mempool.space) | `ACAO: *` | nothing |
| an operator-pinned ASP/esplora | their policy | documented requirement; `/setup` surfaces a CORS failure as such, not as "server down" |

Both were production changes, made with the user's go-ahead (P3). Checked
from the emulator's worker origin, with no proxy: the spike's SDK check (S3)
against production `ark.` (getInfo, `Wallet.create`, balance), and a regtest
arkswapd built with the change (NWC receive and send, and the push ws, which
had failed through the proxy). Preflights count against `swap.`'s per-IP
`init` limit; the 2 h cache keeps that to one per path.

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

The SDK's SSE gets an idle-read watchdog (done in P4,
`src/lib/sse_watchdog.ts`, installed by `createBridge`). arkd writes a
heartbeat into each stream it holds open (batch events, transactions, the
indexer subscription) after `HEARTBEAT_INTERVAL` of silence, 60 s by
default. The watchdog wraps the SDK's own reader through
`configureEventSource`: no event for 3 minutes → close the stream and raise
the error a dropped connection raises. The SDK's existing recovery takes it
from there: the ContractWatcher logs "subscription disconnected;
reconnecting", re-subscribes with backoff and polls every contract, and a
settlement fails and is retried. `test/unit/sse_watchdog.test.ts` runs the
SDK's real reader against a server that sends one heartbeat and goes silent.
arkswapd's push ws needs nothing. It is only an accelerator, and the 30 s
reconciler is the backstop.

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
- `onRenderProcessGone` → `true` and recreate, **in every WebView of the
  app**. The UI's view shares the service view's renderer (§3, S4), and
  an unhandled renderer death in any view kills the app process.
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

**The drill (P4, `test/regtest/kill_storm.test.ts`).** The real bridge
process on the regtest-swap harness alternates NWC `pay_invoice` and
`make_invoice` (paid by `lnd-peer`), 150 sats (4-leaf) to 4,000 sats
(VHTLC). Each round SIGKILLs it once mid-swap, and 40% of the time again
during the restart's reconcile. After each round the drill waits until
both ends agree and checks against lnd-peer's own record: paid ⇔ a settled
row whose preimage hashes to it, otherwise no row or a failed one; no
pending row. At the end the balance must equal the start plus what the
settled rows say moved, fees included. A seed replays a run.

- Kills at a random time first: swaps finish in about a second, so in the
  first 8-round run most kills hit finished swaps, and no pay was ever
  interrupted. Half the rounds now poll the bridge's own database and kill
  the moment a chosen state is written (a pay's NWC row, `init`, `funded`,
  `ln_inflight`; a receive's `funded`, `claimed`). The drill reports how
  many rounds it caught mid-swap and fails if none.
- A send killed at `init` (row written, funding not yet submitted) is
  resolved by the reconciler only after `UNFUNDED_GRACE_MS` (10 min) — the
  indexer's grace before "funding never landed". Then the row fails and
  the invoice stays unpaid (seen: OPEN at lnd-peer). Correct, slow on
  purpose; the drill waits 12 minutes per round.
- **Found a bookkeeping bug (fixed).** A pay settled by the crash-window
  reconcile (`reconcileAtomicSendRows`) booked `fees_paid` 0 and left the
  fee out of the budget counter: the swap row didn't carry the fee, and
  the code said so. The money was right; the rows undercounted it by
  exactly the two interrupted pays' fees (6 + 1 sats). `db.ts` v8 adds
  `atomic_swaps.fee`, the send writes arkswapd's fee there, and the
  reconcile books amount + fee as the live settle does. Rows from before
  v8 still book 0.
- Green, 2026-12-08: seed 103570786, 10 rounds, 13 kills, 7 rounds caught
  mid-swap (pay at `ln_inflight` ×2 and `init` ×1; receive before the
  claim ×4). Every round matched lnd-peer, and the balance added up to
  the msat.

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
- `android/build.sh [install]` bundles `src/host/worker.ts` and
  `worker_page.ts` (`--target browser`) plus `sqlite3.wasm` into the app's
  assets, then runs Gradle. The builtin tripwire (§4.2) bundles the same
  two entries in the unit suite.
- `android/` holds the Gradle project; the Kotlin is 5 files
  (`HostService`, `LoopbackServer`, `MainActivity`, `BootReceiver`,
  `HostLog`).
- Development: a debug build reads `files/config.json` if one was put
  there (`adb shell run-as com.hoppe.bridge sh -c 'cat > files/config.json'`),
  the counterpart of the desktop's `data/config.json`. Its WebViews are
  open to Chrome DevTools (`adb forward … localabstract:webview_devtools_remote_<pid>`).
  A release build has neither. The log is `files/bridge.log`, rotated at
  4 MB.
- The regtest check of P2 ran against `test-script/regtest-swap.sh` through
  `adb reverse` on 7070 (arkd), 3000 (esplora) and 7777 (relay).
  Loopback is a secure context, so the https worker may call them. arkd
  and the esplora send `ACAO: *`. In P2 arkswapd had no CORS yet, so it
  went through `spikes/android-host/web/cors-proxy.ts`. Since P3 it
  serves its own, and the emulator reaches it on 9010 directly. A proxy is
  still the way to reach a server without CORS. Never put one on 9011:
  that is arkswapd's admin port.
- Distribution: signed APK sideload first, then zapstore (as cliprelay
  ships). Google Play would need a `specialUse` justification review
  (**Q-POLICY**), and is not a goal.

## 11. Plan

Each phase ends green or the epic stops there.

| phase | work | exit criteria |
|---|---|---|
| **P0** split, no behavior change | `Db` type, `Platform`, `createBridge`, router + table test, noble hashes, base64, config/fs/signals into the Bun host (`src/index.ts` + `src/host/bun_*.ts`) | typecheck; unit + integration green; regtest drills green; operator bridge redeployed and indistinguishable |
| **P1** WasmDb | adapter + dual-run suite (done 2026-12-06: `src/host/wasm_db.ts`, `bun run test:wasm`, `test/unit/wasm_db.test.ts`) | full suite green on both drivers |
| **P2** S4 + Android host | transport spike, then worker host, Kotlin host, token, export download (done 2026-12-06: §3 S4, §4 files, §6.2) | on the emulator against a regtest stack: `/setup`, dashboard, live SSE, NWC `get_info` / `make_invoice` / `pay_invoice`, exit page renders |
| **P3** ops | arkswapd CORS (code), `ark.` nginx override removal (VPS) — **user approval** (done 2026-12-07: §7.1; `swap.` serves it once arkswapd is redeployed) | WebView origin reaches both |
| **P4** durability | Q-POWER, Q-STORE answers; import/recovery views; kill-storm drill; SSE idle-read watchdog (§7.2) (done 2026-12-08: §5.3, §5.4, §7.2, §8.2) | drill green; decisions recorded here |
| **P5** soak | user's phone, mainnet, small amounts, a week | no missed NWC/CLINK request attributable to the host; battery cost recorded |

**P2 exit, 2026-12-06** (emulator API 36, WebView 133, a fresh regtest
harness; the UI driven through its own WebView over DevTools):

- `/setup` ("Generate new nsec") passed the server-pair check and brought
  the wallet up in the worker; the core boots in 10.4–10.6 s, 10 s of it
  the outbox lookup a regtest relay can't answer.
- The dashboard rendered. The balance tile updated over SSE without a
  reload.
- NWC from the Mac over the harness relay:
  - `get_info` 545 ms, `get_balance` 610 ms;
  - `make_invoice` 7,000 sats, paid by `lnd-peer`, then `lookup_invoice`
    showed it settled;
  - `pay_invoice` of 5,000 sats (fee 25 sats) and of 21 sats, about 1 s
    each, with preimages matching the hashes.
- `/exit` rendered 4/4 exit-ready, with costs.
- The backup download went through the SAF picker. The file opened in
  the sqlite3 CLI with the account, the connection and three NWC rows,
  and the temp copy was gone.
- A force-stop and reopen came back in ready mode from OPFS. A SIGKILL of
  the app process got a START_STICKY restart in 3 s with no UI, and NWC
  answered.
- The suite: 810 on bun, 809 on wasm. The desktop drill
  (`bridge_nwc`): 8/8.

Seen on the way, not host bugs:

- A `get_balance` that lands while a settle is running reads 0, because
  the SDK masks the inputs. Regtest's 2 h batches make auto-refresh
  consolidate on every boot, so it showed there. On mainnet it is rare.
- The balance tile doesn't move on an incoming Ark payment until
  something refreshes the cache. The desktop behaves the same.

## 12. Risks and open questions

- **Q-OEM** — Samsung or other OEM "sleeping apps" kill or freeze a FGS app.
  Samsung S22+ / One UI 8: no kill or freeze in 11 h swiped away, through
  5.4 h of deep Doze, battery-exempt (§3). Other OEMs are untested. If one
  hits it: guide the user to exempt the app. A design change can't fix an
  OEM that ignores the platform contract.
- **D-WS** — half-open sockets on mobile. Decided (a), with no host
  WebSocket (§7.2).
- **One renderer for the UI and the engine** (§3, S4). A UI page that
  crashes or hangs the renderer restarts the core with it. That is the
  same path as any kill, so the money paths are covered (§8.2). The UI's
  JS shares a main thread with the service's hidden page only. The core
  runs on its own worker thread, and the port goes straight to it, so the
  UI's traffic never waits on the page.
- **Q-POWER / Q-STORE** — answered in P4 (§5.3): commits survive a power
  cut; the storage can be evicted on a nearly full phone, and the app then
  offers only a restore.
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
