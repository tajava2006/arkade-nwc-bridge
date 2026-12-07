// The worker's end of the Android transport (APP_DESIGN.md §6.2). The Kotlin
// LoopbackServer turns each HTTP request into messages on a MessagePort; this
// turns them back into a Request, calls the core's fetch, and streams the
// Response back the same way. Nothing here knows a route, and the core knows
// nothing of the pipe.
//
// Messages, in order per request id (a port keeps order):
//   in   {t:'req', id, method, url, headers, body}  JSON string
//        [u32 id][bytes]                            ArrayBuffer, the body, if body: true
//        {t:'abort', id}                            the client went away
//        {t:<other>, ...}                           the host's own control (opts.onControl)
//   out  {t:'ready'}                                once, when attached
//        {t:'head', id, status, headers}
//        [u32 id][bytes]                            each body chunk
//        {t:'end', id} | {t:'error', id, message}
// Control frames are JSON strings and data frames ArrayBuffers, because a
// native WebMessagePort carries exactly those two kinds.

/** A MessagePort as the worker sees it (no DOM lib in this project's types). */
export interface MessagePortLike {
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void
  onmessage: ((event: { data: unknown }) => void) | null
}

export type FetchHandler = (req: Request) => Response | Promise<Response>

interface RequestHead {
  t: 'req'
  id: number
  method: string
  url: string
  headers: [string, string][]
  body: boolean
}

type Control = RequestHead | { t: 'abort'; id: number } | { t: string; id?: never }

export interface PortIngressOptions {
  log?: (line: string) => void
  /** Control frames that aren't HTTP (the host's stop, say), parsed. */
  onControl?: (frame: { t: string } & Record<string, unknown>) => void
}

export interface PortIngress {
  /** Requests whose response has not ended. */
  readonly inflight: number
  /** A control frame of the host's own, back down the pipe. */
  send(frame: object): void
  close(): void
}

export function servePort(port: MessagePortLike, fetch: FetchHandler, opts: PortIngressOptions = {}): PortIngress {
  const log = opts.log ?? (() => {})
  const awaitingBody = new Map<number, RequestHead>()
  const inflight = new Map<number, AbortController>()
  let closed = false

  const send = (frame: object): void => port.postMessage(JSON.stringify(frame))
  const sendChunk = (id: number, chunk: Uint8Array): void => {
    const buf = new ArrayBuffer(4 + chunk.byteLength)
    new DataView(buf).setUint32(0, id)
    new Uint8Array(buf, 4).set(chunk)
    port.postMessage(buf, [buf])
  }

  const dispatch = async (head: RequestHead, body: ArrayBuffer | null): Promise<void> => {
    const abort = new AbortController()
    inflight.set(head.id, abort)
    try {
      const req = new Request(head.url, {
        method: head.method,
        headers: head.headers,
        body: head.method === 'GET' || head.method === 'HEAD' ? null : body,
        signal: abort.signal,
      })
      // A Request built by script drops the forbidden headers — Host and
      // Origin among them, which the core's DNS-rebinding and CSRF guards
      // read. A standalone Headers keeps every name, so put the request's
      // headers back as they arrived.
      Object.defineProperty(req, 'headers', { value: new Headers(head.headers) })

      const res = await fetch(req)
      if (abort.signal.aborted) {
        await res.body?.cancel()
        return
      }
      send({ t: 'head', id: head.id, status: res.status, headers: [...res.headers] })
      if (res.body && head.method !== 'HEAD') {
        const reader = res.body.getReader()
        const stop = (): void => void reader.cancel().catch(() => {})
        abort.signal.addEventListener('abort', stop, { once: true })
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done || abort.signal.aborted) break
            if (value && value.byteLength > 0) sendChunk(head.id, value)
          }
        } finally {
          abort.signal.removeEventListener('abort', stop)
        }
      } else {
        await res.body?.cancel()
      }
      if (!abort.signal.aborted) send({ t: 'end', id: head.id })
    } catch (err) {
      if (!abort.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err)
        log(`ingress: ${head.method} ${new URL(head.url).pathname} failed: ${message}`)
        send({ t: 'error', id: head.id, message })
      }
    } finally {
      inflight.delete(head.id)
    }
  }

  port.onmessage = (event) => {
    if (closed) return
    const data: unknown = event.data
    if (data instanceof ArrayBuffer) {
      const id = new DataView(data).getUint32(0)
      const head = awaitingBody.get(id)
      if (!head) return log(`ingress: body for unknown request ${id}`)
      awaitingBody.delete(id)
      void dispatch(head, data.slice(4))
      return
    }
    if (typeof data !== 'string') return log(`ingress: unexpected message ${Object.prototype.toString.call(data)}`)
    let frame: Control
    try {
      frame = JSON.parse(data) as Control
    } catch {
      return log('ingress: unparsable control frame')
    }
    if (frame.t === 'req') {
      const head = frame as RequestHead
      if (head.body) awaitingBody.set(head.id, head)
      else void dispatch(head, null)
    } else if (frame.t === 'abort') {
      const id = (frame as { id: number }).id
      awaitingBody.delete(id)
      inflight.get(id)?.abort()
    } else {
      opts.onControl?.(frame as { t: string } & Record<string, unknown>)
    }
  }
  send({ t: 'ready' })

  return {
    get inflight() {
      return inflight.size
    },
    send,
    close() {
      closed = true
      port.onmessage = null
      for (const abort of inflight.values()) abort.abort()
    },
  }
}
