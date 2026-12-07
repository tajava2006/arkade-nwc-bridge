// The Android host's worker (APP_DESIGN.md §4): the core in a module Worker
// inside the WebView the foreground service owns. The page (worker_page.ts)
// starts it and hands it one message — the service's init, carrying the port
// LoopbackServer speaks HTTP over — and from then on this file is the whole
// host: storage, config, the HTTP ingress, the log, the stop.
//
// No polyfills import: the bun ESM-warming trap doesn't exist in a browser
// bundle, and a worker has EventSource and WebSocket natively.
import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import { getPublicKey, nip19 } from 'nostr-tools'
import { loadAccount } from '../account'
import { configFrom, type ConfigOverrides } from '../config'
import type { Db } from '../db'
import { createBridge, type Bridge } from '../core'
import { html, type RawHtml } from '../lib/html'
import { servePort, type MessagePortLike, type PortIngress } from './port_ingress'
import { WasmDb } from './wasm_db'

/** What the service posts, once per worker, with the port as its transfer. */
export interface WorkerInit {
  t: 'init'
  /** LoopbackServer's ephemeral port: the core's Origin guard compares against it. */
  httpPort: number
  /** files/config.json from app storage, if a developer put one there; {} otherwise. */
  overrides: ConfigOverrides
  /**
   * The npub the service last heard this worker report (files/account.json),
   * kept outside the WebView's storage. Set while the database has no
   * account means the storage went away underneath (APP_DESIGN.md §5.3).
   */
  account: string | null
}

// The worker has no console of its own anyone reads; the page forwards these
// lines to the service's log file.
type Level = 'log' | 'info' | 'warn' | 'error' | 'debug'
// The worker global, typed by hand: the project's types carry no DOM/worker lib.
const scope = globalThis as unknown as {
  postMessage(msg: object): void
  addEventListener(type: 'message', fn: (e: { data: unknown; ports: readonly MessagePort[] }) => void): void
  location: { href: string }
}
const post = (msg: object): void => scope.postMessage(msg)
const fmt = (a: unknown): string => {
  if (typeof a === 'string') return a
  if (a instanceof Error) return a.stack ?? `${a.name}: ${a.message}`
  try {
    return JSON.stringify(a, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))
  } catch {
    return String(a)
  }
}
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as Level[]) {
  console[level] = (...args: unknown[]) => post({ t: 'log', level, msg: args.map(fmt).join(' ') })
}

const startedAt = Date.now()
const DB_FILE = '/bridge.sqlite3'
// Under the 4 s the service waits for `stopped`, so the answer gets there.
const STOP_DEADLINE_MS = 3_000

let bridge: Bridge | null = null
let sqlite: Sqlite3Static | null = null
let db: Db | null = null
// The npub the service has on record (files/account.json), outside this storage.
let reported: string | null = null
let bootError: string | null = null
let ingress: PortIngress | null = null

scope.addEventListener('message', (e) => {
  const init = e.data as WorkerInit
  if (init?.t !== 'init' || !e.ports[0]) return
  if (ingress) return console.warn('worker: a second init — ignored (one per worker)')
  ingress = servePort(e.ports[0] as unknown as MessagePortLike, handle, {
    log: (line) => console.warn(line),
    onControl: (frame) => {
      if (frame.t === 'stop') void stop()
    },
  })
  boot(init).catch((err: unknown) => {
    bootError = fmt(err)
    console.error(`worker: boot failed: ${bootError}`)
  })
})
console.log('worker: loaded, waiting for init')

async function boot(init: WorkerInit): Promise<void> {
  const opened = await openDb()
  db = opened
  reported = init.account
  const config = { ...configFrom(init.overrides), httpBind: '127.0.0.1', httpPort: init.httpPort }
  bridge = await createBridge({
    config,
    readOverrides: () => init.overrides,
    openDb: () => opened,
    knownAccount: init.account,
    openImage: (bytes) => WasmDb.deserialize(sqlite!, bytes),
    WebSocket,
  })
  console.log(`worker: core up after ${Date.now() - startedAt} ms`)
  reportAccount()
}

const currentNpub = (): string | null => {
  const account = db ? loadAccount(db) : null
  return account ? nip19.npubEncode(getPublicKey(account.privateKey)) : null
}

// Tells the service which account this storage holds, whenever that changes,
// so the next start can tell a vanished storage from a new install (the
// core's knownAccount). Only ever a new account: nothing in the app removes
// one, and Android's "Clear storage" removes the service's record with it.
function reportAccount(): void {
  const npub = currentNpub()
  if (!npub || npub === reported) return
  reported = npub
  ingress?.send({ t: 'account', npub })
  console.log(`worker: account ${npub} reported to the service`)
}

// OPFS through the SAH pool VFS: synchronous file handles, so the core's
// synchronous Db contract holds. One connection, which is all the core opens.
async function openDb(): Promise<WasmDb> {
  // The typings omit the Emscripten options the runtime reads. The wasm sits
  // next to this bundle; once bundled, import.meta.url no longer points there.
  const init = sqlite3InitModule as unknown as (o: {
    locateFile: (f: string) => string
    printErr: (s: string) => void
  }) => Promise<Sqlite3Static>
  const sqlite3 = await init({
    locateFile: (f) => new URL(f, scope.location.href).href,
    printErr: (s) => console.warn(`sqlite: ${s}`),
  })
  sqlite = sqlite3
  const pool = await installPool(sqlite3)
  const db = new WasmDb(sqlite3, new pool.OpfsSAHPoolDb(DB_FILE))
  // Rollback journal (WAL on OPFS is exclusive-lock-only at best) — and with
  // it FULL, since NORMAL can corrupt a rollback-journal database on power
  // loss (APP_DESIGN.md §5.2). Pragmas are the host's; migrations are core.
  db.exec('PRAGMA journal_mode = DELETE')
  db.exec('PRAGMA synchronous = FULL')
  console.log(`worker: sqlite ${sqlite3.version.libVersion} on OPFS (${pool.getFileCount()} files in the pool)`)
  return db
}

// The pool is one worker's at a time. The previous worker can still hold it
// for a moment: a restart can begin while the old WebView is being torn down
// (the service waits up to 4 s for the old core's stop). So retry for a
// while rather than fail the boot. preserveOnInitFailure keeps the storage
// on a failed attempt; forceReinitIfPreviouslyFailed lets the next one run
// instead of returning the cached failure (both sqlite 3.54; the typings omit
// the second).
async function installPool(sqlite3: Sqlite3Static) {
  const opts = { name: 'bridge', preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true }
  for (let attempt = 1; ; attempt++) {
    try {
      return await sqlite3.installOpfsSAHPoolVfs(opts as Parameters<Sqlite3Static['installOpfsSAHPoolVfs']>[0])
    } catch (err) {
      if (attempt >= 30) throw err
      console.warn(`worker: OPFS pool busy (attempt ${attempt}): ${fmt(err)} — retrying`)
      await new Promise((r) => setTimeout(r, 500))
    }
  }
}

function handle(req: Request): Response | Promise<Response> {
  if (bridge) {
    // A POST is what can create an account (/setup, /setup/import).
    if (req.method === 'POST') {
      return Promise.resolve(bridge.fetch(req)).then((res) => {
        reportAccount()
        return res
      })
    }
    return bridge.fetch(req)
  }
  if (bootError) {
    return page(
      500,
      html`<h2>The wallet engine failed to start</h2><pre>${bootError}</pre>
        <p>Restart the app. If it keeps happening, the log has the details.</p>`,
    )
  }
  // Not up yet: the first boot attempt still runs (it waits on the Ark server
  // when there is an account). Keep the page coming back until it is.
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('starting', { status: 503 })
  const s = Math.round((Date.now() - startedAt) / 1000)
  return page(200, html`<p>Starting the wallet engine… ${s}s</p>`, html`<meta http-equiv="refresh" content="1">`)
}

function page(status: number, body: RawHtml, head: RawHtml = html``): Response {
  return new Response(
    html`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}
      <title>Bridge</title><body style="font-family:system-ui,sans-serif;margin:1.5em">${body}</body>`.value,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )
}

// The service is going away (onDestroy). A missed deadline is just a kill,
// which the core already survives (APP_DESIGN.md §8.2).
async function stop(): Promise<void> {
  const b = bridge
  bridge = null
  const t0 = Date.now()
  console.log('worker: stop requested')
  try {
    if (b) {
      await Promise.race([b.stop(), new Promise((r) => setTimeout(r, STOP_DEADLINE_MS))])
    }
  } catch (err) {
    console.warn(`worker: stop: ${fmt(err)}`)
  } finally {
    console.log(`worker: stopped after ${Date.now() - t0} ms`)
    ingress?.send({ t: 'stopped' })
  }
}
