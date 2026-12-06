# Spike: can a service-owned WebView be the bridge core's runtime on Android?

Throwaway. It answers the go/no-go questions for running the bridge on
Android with **one core** (the same TS as the Bun build) whose JS runtime is
the system WebView, owned by a foreground service instead of an Activity —
the way Amber keeps its signer alive, but with our code staying TypeScript.
No bridge code is used here; the worker below stands in for the core.

## What it is

```
android/   Kotlin app
  HostService   specialUse foreground service (Amber's recipe: START_STICKY,
                boot start, battery exemption, network callback, no wake lock).
                Builds its own WebView from the application context, renderer
                policy IMPORTANT / not waived, loads assets/web/host.html.
                Logs screen on/off, Doze, network, renderer death, task removal.
  MainActivity  control panel only (start/stop, battery exemption, log view).
                Never touches the service's WebView.
web/
  src/worker.ts the stand-in core, a module worker inside that WebView:
                nostr request in → fetch (mempool tip) → sqlite-wasm/OPFS
                transaction → nostr reply out; plus a 30 s heartbeat row.
  driver.ts     runs on an always-on machine; sends a request every N seconds
                and logs the round trip (the NWC client's view).
```

Kinds 25910/25911 (ephemeral) on relay.primal.net + nos.lol.

## Questions and pass criteria

| | question | pass |
|---|---|---|
| S1 | Does JS no Activity owns keep doing real work — screen off, app swiped away, after a reboot that never opens the UI? | ≥ 95 % of driver requests answered within 30 s over a night, in each scenario below; no unrecovered renderer death |
| S2 | sqlite-wasm on OPFS (SAH pool VFS, sync API in the worker): durable across kills/reboots, transactions atomic? | `integrity=ok`, boot counter and rows monotonic across restarts, `inv=true` (requests rows == counter) on every reply |
| — | timer throttling (informational) | beat gaps while asleep; event-driven work matters more than timers |

S3: the real Ark SDK (0.5.11, configured as the bridge's `initArkWallet`)
boots in this worker against a mainnet Ark server, read-only with a
throwaway key (`src/s3.ts`, enabled by the `ark=` query).

## Results so far — emulator (2026-12-04, API 36 / Android 16, WebView 133)

Driver every 15 s throughout: **55/55 answered, 0 timeouts**, p50 0.89 s,
p95 3.7 s; the slow ones are all right after a kill (2–4 s) or the reboot
(26 s — caught up through the subscription's `since` window).

| test | result |
|---|---|
| app swiped away + screen off + forced deep Doze, battery-exempt, 4 min | 17/17, RTT ≈ 0.86 s, worker beat gap exactly 30 s (no timer throttling) |
| same, **not** battery-exempt | 16/16 — a foreground-service process is outside Doze's network lockout; the exemption is insurance against OEM killers and restarts |
| renderer priority | our renderer `oom_score_adj` 201 (the FGS app is 200); another app's default-policy renderer sat at 935 (cached). `RENDERER_PRIORITY_IMPORTANT` is doing its job |
| kill -9 the renderer | `onRenderProcessGone` → new WebView in 2 s → serving again in ~4 s, DB intact |
| kill -9 the app process | START_STICKY restart in ~1 s with no UI, DB intact |
| app update (`adb install -r`) | data kept; `MY_PACKAGE_REPLACED` restarts the service |
| reboot, UI never opened | `BOOT_COMPLETED` → service → worker → relays up; DB intact |
| S2: renderer killed 13× mid-write (2-statement txn every 20 ms) | 13/13 boots `atomic=true`, `integrity=ok`; 3,264 txns, zero torn. SAH pool runs `journal_mode=delete` (no WAL) |
| S3 | `getInfo` (network=bitcoin, our signer key), `Wallet.create`, address, balance, vtxos, `script/subscribe` POSTs and the SDK's SSE stream — all from the worker |

## Results — phone overnight (2026-12-04 23:43 → 12-05 10:43 KST)

Galaxy S22+ (SM-S906N), Android 16 / One UI 8, WebView 158, home Wi-Fi,
battery-exempt (user whitelist, standby bucket EXEMPTED). Swiped away at
23:45, then the owner's normal night: the phone was used on and off until
02:41, then left alone. Driver every 120 s to both relays.

| | result |
|---|---|
| answered | **330/330, 0 timeouts**, p50 1.49 s, p95 1.9 s, max 3.2 s |
| residency | one process all night (`boot=1`, up 11 h): no restart, no renderer death, no `onTrimMemory` |
| deep Doze | 4 windows, 5.4 h in all (03:43–04:43, 04:46–06:46, 06:57–08:26, 09:39–10:34); the 162 requests inside: p50 1.59 s, p95 2.1 s, max 3.2 s |
| timers | 30 s beat ran 30–69 s apart (973 beats vs 1,320 scheduled): the CPU sleeps between network wake-ups; requests weren't delayed |
| relays | nos.lol delivered 328 first, primal 5; one clean close from primal (01:46), back in 7 s |
| network | Wi-Fi the whole night, no change, so half-open sockets weren't tested (see below) |
| reboot, unlock only | kernel up ≈10:46, `BOOT_COMPLETED` → service at 10:48:02, worker serving 3 s later; caught the request sent 14 s earlier (nos.lol still held the ephemeral event); the one sent mid-reboot timed out. 35/35 answered in the next hour |
| battery | batterystats: **20.3 mAh** for 12 h 9 min as a FGS (0.46 % of 4,370 mAh) — CPU u 2m41s + s 5m09s, Wi-Fi 5.4 MB in / 5.3 MB out, 4.7 min of wake locks. Deep-idle drain that night 2.13 %/h (1 % per 28 min) vs 1.66–2.66 %/h on the eight nights before without the app. The 77 → 40 % overnight was the owner's use and normal idle |

Still open after this night: other OEMs (Xiaomi etc.), power loss (a kill
keeps the page cache; a dead battery doesn't), and half-open sockets (the
quiet run below). On a phone with a PIN,
`BOOT_COMPLETED` arrives only after the first unlock (app data is
credential-encrypted).

## Results — phone quiet run (2026-12-05 11:58 → 12-06 19:21 KST, the D-WS test)

Same phone, carried as usual (home, out, back; Wi-Fi ↔ cellular handoffs
as they came). Driver `--every 1800 --alternate`: one request per
30 min, each to a single relay in turn, so each phone-side socket sat idle
an hour between its requests. The spike runs **without** `enablePing`, so
nothing on the client probes liveness.

| | result |
|---|---|
| answered | **63/63, 0 timeouts**, p50 2.6 s, p95 3.3 s, max 4.6 s. The phone-side receive lag rose from ~0.2 s to ~1 s against the overnight run: the radio wakes from idle |
| handoffs | 6 (12-05 12:11 W→C, 14:48 C→W, 17:00 W→C, 18:03 C→W; 12-06 13:54 W→C, 19:21 C→W). **Every time, Chromium closed both sockets within 2 s of the network event** (`sub closed` right after `network now`), and both subs were back ~6 s later. Not one half-open socket |
| idle on cellular | sockets held 2.6 h, 1.1 h and 5.5 h on cellular; the 5.5 h stretch had 11 requests, alternating relays, all answered |
| WebView update | Play updated WebView 158.0.8127.51 → .92 at 16:05:59 → app killed → START_STICKY at 16:06:01 (`systemRestart=true`), `boot=4`, invariant held |
| deep Doze | several windows both nights; no effect on answers |
| battery (out, mostly cellular) | since the 12-06 13:08 charge, 6.3 h: **5.96 mAh** (0.14 %), mobile radio active 3 m 39 s over 76 wake-ups, 309 KB in / 211 KB out; the phone drained 1,523 mAh in that time |

Verdict for D-WS: (a), keep the browser WebSocket (APP_DESIGN §7.2).

## Run

```bash
./build.sh install          # build + adb install -r (or sideload android/app/build/outputs/apk/debug/app-debug.apk)
```

On the phone: open **Bridge host spike** → allow notifications → **Battery:
don't optimize this app** → **Start service** → **Copy npub**.

On an always-on machine (Mac: prefix with `caffeinate -i`):

```bash
cd web && bun driver.ts <npub> --every 120 --timeout 60
```

Keep the interval in minutes, not seconds, for overnight runs: these are
public relays, and our IP has been blocked by nos.lol before. For the
half-open-socket test: `--every 1800 --alternate`.

S3 on a device (dev proxy; no production change):

```bash
cd web && bun cors-proxy.ts --upstream https://ark.example.com &
adb reverse tcp:7171 tcp:7171
adb shell am start -n com.hoppe.bridgespike/.MainActivity --ez start true --es query 'ark=http://127.0.0.1:7171'
# the query applies on the next WebView creation: Stop + Start the service
```

Scenarios, each for hours:

1. app in recents, screen off
2. app **swiped away** from recents, screen off (the log shows `task removed`)
3. **reboot** the phone, don't unlock-and-open the app (boot start; `systemRestart`/`boot receiver` lines)

Read results: the driver log (`web/driver-<date>.log`, hourly `SUMMARY`
lines) and the phone log (in-app, **Share log**, or
`adb exec-out run-as com.hoppe.bridgespike cat files/spike.log`).
