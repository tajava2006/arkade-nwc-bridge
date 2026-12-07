// The page the Android service's WebView loads (android/…/assets/web/host.html).
// It owns the worker — a dedicated worker lives as long as its document —
// and does two things: hand the worker the service's init with the port, and
// forward the worker's log lines to the service (HostBridge), which keeps the
// log file. Nothing here touches a request: the port goes straight to the
// worker, so the UI's traffic never waits on this page's main thread, which
// it shares with the UI WebView (one renderer process per app).
declare const HostBridge: { log(line: string): void } | undefined

// The page's globals, typed by hand: the project's types carry no DOM lib.
interface Port {
  postMessage(msg: unknown, transfer?: unknown[]): void
  onmessage: ((e: { data: unknown }) => void) | null
}
const page = globalThis as unknown as {
  addEventListener(type: 'message', fn: (e: { data: unknown; ports: readonly Port[] }) => void): void
  Worker: new (
    url: string,
    opts: { type: 'module' },
  ) => {
    postMessage(msg: unknown, transfer: unknown[]): void
    onmessage: ((e: { data: unknown }) => void) | null
    onerror: ((e: { message: string; filename: string; lineno: number }) => void) | null
  }
  MessageChannel: new () => { port1: Port; port2: Port }
  navigator: {
    userAgent: string
    storage?: { persist(): Promise<boolean>; estimate(): Promise<{ usage?: number; quota?: number }> }
  }
}

const out = (line: string): void => {
  try {
    HostBridge?.log(line)
  } catch {
    // a log line is never worth breaking the page over
  }
}

const worker = new page.Worker('./worker.js', { type: 'module' })
worker.onmessage = (e) => {
  const m = e.data as { t?: string; level?: string; msg?: string }
  if (m?.t !== 'log') return
  const tag = m.level === 'log' || m.level === 'info' ? '' : `${String(m.level).toUpperCase()} `
  out(`${tag}${m.msg}`)
}
worker.onerror = (e) => out(`ERROR worker: ${e.message} @ ${e.filename}:${e.lineno}`)

// The service posts its init as a JSON string with the port attached
// (WebViewCompat.postWebMessage: no origin, no source). Transfer the port on;
// should a WebView refuse to move a native port into a worker, relay instead —
// one hop through this page, the same frames.
page.addEventListener('message', (e) => {
  if (typeof e.data !== 'string' || !e.ports[0]) return
  let init: { t?: string }
  try {
    init = JSON.parse(e.data) as { t?: string }
  } catch {
    return
  }
  if (init.t !== 'init') return
  const port = e.ports[0]
  try {
    worker.postMessage(init, [port])
  } catch (err) {
    out(`WARN port: transfer to the worker failed (${err instanceof Error ? err.message : String(err)}) — relaying`)
    const { port1, port2 } = new page.MessageChannel()
    const pass = (to: Port) => (m: { data: unknown }) =>
      to.postMessage(m.data, m.data instanceof ArrayBuffer ? [m.data] : [])
    port.onmessage = pass(port1)
    port1.onmessage = pass(port)
    worker.postMessage(init, [port2])
  }
})
out(`page: loaded (${page.navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? page.navigator.userAgent})`)

// Ask for persistent storage, for the record: WebView refuses it
// (AwPermissionManager denies PERSISTENT_STORAGE), so the database stays
// evictable on low disk and the service's account record is the guard
// (APP_DESIGN.md §5.3). persist() exists on pages only, not in workers.
const storage = page.navigator.storage
if (storage) {
  void Promise.all([storage.persist(), storage.estimate()])
    .then(([persisted, est]) =>
      out(
        `page: storage persist=${persisted} usage=${Math.round((est.usage ?? 0) / 1024)} KB ` +
          `quota=${Math.round((est.quota ?? 0) / 1048576)} MB`,
      ),
    )
    .catch((err: unknown) => out(`WARN page: storage persist/estimate failed: ${String(err)}`))
}
