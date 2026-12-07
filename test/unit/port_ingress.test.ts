import { afterEach, describe, expect, test } from 'bun:test'
import { servePort, type FetchHandler, type PortIngress } from '../../src/host/port_ingress'

// The Kotlin side of the pipe, played in TS over a MessageChannel: it frames
// requests exactly as LoopbackServer does and collects what comes back.

interface Collected {
  status?: number
  headers?: [string, string][]
  body: Uint8Array[]
  end: boolean
  error?: string
}

function harness(fetch: FetchHandler) {
  const { port1: native, port2: worker } = new MessageChannel()
  const frames: unknown[] = []
  const byId = new Map<number, Collected>()
  const waiters: (() => void)[] = []
  const get = (id: number): Collected => {
    let c = byId.get(id)
    if (!c) byId.set(id, (c = { body: [], end: false }))
    return c
  }
  native.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      const id = new DataView(e.data).getUint32(0)
      get(id).body.push(new Uint8Array(e.data.slice(4)))
    } else {
      const f = JSON.parse(e.data as string)
      frames.push(f)
      if (f.t === 'head') Object.assign(get(f.id), { status: f.status, headers: f.headers })
      if (f.t === 'end') get(f.id).end = true
      if (f.t === 'error') get(f.id).error = f.message
    }
    waiters.splice(0).forEach((w) => w())
  }
  const ingress = servePort(worker as unknown as Parameters<typeof servePort>[0], fetch)
  let next = 1
  const request = (method: string, path: string, opts: { headers?: [string, string][]; body?: Uint8Array } = {}): number => {
    const id = next++
    native.postMessage(
      JSON.stringify({ t: 'req', id, method, url: `http://127.0.0.1:4111${path}`, headers: opts.headers ?? [], body: !!opts.body }),
    )
    if (opts.body) {
      const buf = new ArrayBuffer(4 + opts.body.byteLength)
      new DataView(buf).setUint32(0, id)
      new Uint8Array(buf, 4).set(opts.body)
      native.postMessage(buf, [buf])
    }
    return id
  }
  const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const deadline = Date.now() + ms
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('timeout')
      await new Promise<void>((r) => {
        waiters.push(r)
        setTimeout(r, 20)
      })
    }
  }
  const text = (id: number): string => new TextDecoder().decode(Buffer.concat(get(id).body))
  return { native, ingress, frames, get, request, until, text, abort: (id: number) => native.postMessage(JSON.stringify({ t: 'abort', id })) }
}

let open: { native: MessagePort; ingress: PortIngress }[] = []
afterEach(() => {
  for (const h of open) {
    h.ingress.close()
    h.native.close()
  }
  open = []
})
const make = (fetch: FetchHandler) => {
  const h = harness(fetch)
  open.push(h)
  return h
}

describe('port ingress', () => {
  test('announces itself, then answers a GET with head, body and end', async () => {
    const h = make((req) => new Response(`hello ${new URL(req.url).searchParams.get('n')}`, { headers: { 'x-a': '1' } }))
    const id = h.request('GET', '/x?n=7')
    await h.until(() => h.get(id).end)
    expect(h.frames[0]).toEqual({ t: 'ready' })
    expect(h.get(id).status).toBe(200)
    expect(h.get(id).headers).toContainEqual(['x-a', '1'])
    expect(h.text(id)).toBe('hello 7')
  })

  test('hands the core the Host and Origin headers as they arrived', async () => {
    let seen: Record<string, string | null> = {}
    const h = make((req) => {
      seen = { host: req.headers.get('host'), origin: req.headers.get('origin'), ct: req.headers.get('content-type') }
      return new Response('ok')
    })
    const id = h.request('POST', '/send', {
      headers: [
        ['host', '127.0.0.1:4111'],
        ['origin', 'http://127.0.0.1:4111'],
        ['content-type', 'application/x-www-form-urlencoded'],
      ],
      body: new TextEncoder().encode('a=1'),
    })
    await h.until(() => h.get(id).end)
    expect(seen).toEqual({ host: '127.0.0.1:4111', origin: 'http://127.0.0.1:4111', ct: 'application/x-www-form-urlencoded' })
  })

  test('a 1 MB POST body arrives byte for byte; a form body parses', async () => {
    const big = crypto.getRandomValues(new Uint8Array(65536))
    const body = new Uint8Array(1 << 20)
    for (let i = 0; i < 16; i++) body.set(big, i * 65536)
    const h = make(async (req) => {
      if (new URL(req.url).pathname === '/form') return Response.json(Object.fromEntries(await req.formData()))
      const got = new Uint8Array(await req.arrayBuffer())
      return new Response(String(got.length === body.length && got.every((b, i) => b === body[i])))
    })
    const a = h.request('POST', '/echo', { body })
    const b = h.request('POST', '/form', {
      headers: [['content-type', 'application/x-www-form-urlencoded']],
      body: new TextEncoder().encode('amount=21&note=caf%C3%A9'),
    })
    await h.until(() => h.get(a).end && h.get(b).end)
    expect(h.text(a)).toBe('true')
    expect(JSON.parse(h.text(b))).toEqual({ amount: '21', note: 'café' })
  })

  test('HEAD gets the head and no body', async () => {
    const h = make(() => new Response('a body the GET handler wrote'))
    const id = h.request('HEAD', '/')
    await h.until(() => h.get(id).end)
    expect(h.get(id).status).toBe(200)
    expect(h.get(id).body).toEqual([])
  })

  test('requests run concurrently and keep their own ids', async () => {
    const h = make(async (req) => {
      const ms = Number(new URL(req.url).searchParams.get('ms'))
      await Bun.sleep(ms)
      return new Response(String(ms))
    })
    const t0 = Date.now()
    const ids = [300, 100, 200, 300, 100, 200, 300, 100, 200, 300].map((ms) => h.request('GET', `/slow?ms=${ms}`))
    await h.until(() => ids.every((id) => h.get(id).end))
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(ids.map((id) => h.text(id))).toEqual(['300', '100', '200', '300', '100', '200', '300', '100', '200', '300'])
  })

  test('a streaming body (SSE) flows chunk by chunk; abort cancels it and the request signal', async () => {
    let cancelled = false
    let signalAborted = false
    const h = make((req) => {
      req.signal.addEventListener('abort', () => (signalAborted = true))
      let n = 0
      let timer: ReturnType<typeof setInterval>
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          timer = setInterval(() => c.enqueue(new TextEncoder().encode(`data: ${n++}\n\n`)), 20)
        },
        cancel() {
          cancelled = true
          clearInterval(timer)
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    })
    const id = h.request('GET', '/events')
    await h.until(() => h.get(id).body.length >= 3)
    expect(h.text(id).startsWith('data: 0\n\ndata: 1\n\n')).toBe(true)
    h.abort(id)
    await h.until(() => cancelled && signalAborted)
    const chunks = h.get(id).body.length
    await Bun.sleep(80)
    expect(h.get(id).body.length).toBe(chunks)
    expect(h.get(id).end).toBe(false)
    expect(h.ingress.inflight).toBe(0)
  })

  test('a handler that throws becomes an error frame; others are unaffected', async () => {
    const h = make((req) => {
      if (new URL(req.url).pathname === '/boom') throw new Error('kaboom')
      return new Response('fine')
    })
    const bad = h.request('GET', '/boom')
    const good = h.request('GET', '/ok')
    await h.until(() => h.get(bad).error !== undefined && h.get(good).end)
    expect(h.get(bad).error).toBe('kaboom')
    expect(h.get(bad).status).toBeUndefined()
    expect(h.text(good)).toBe('fine')
  })

  test("the host's own control frames reach onControl; send() answers on the same pipe", async () => {
    const { port1: native, port2: worker } = new MessageChannel()
    const got: string[] = []
    native.onmessage = (e) => got.push(e.data as string)
    const seen: unknown[] = []
    const ingress = servePort(worker as unknown as Parameters<typeof servePort>[0], () => new Response('x'), {
      onControl: (f) => {
        seen.push(f)
        ingress.send({ t: 'stopped' })
      },
    })
    open.push({ native, ingress })
    native.postMessage(JSON.stringify({ t: 'stop', deadlineMs: 3000 }))
    const deadline = Date.now() + 2000
    while (got.length < 2 && Date.now() < deadline) await Bun.sleep(10)
    expect(seen).toEqual([{ t: 'stop', deadlineMs: 3000 }])
    expect(got.map((g) => JSON.parse(g))).toEqual([{ t: 'ready' }, { t: 'stopped' }])
  })

  test('a 303 passes through with its relative Location', async () => {
    const h = make(() => new Response(null, { status: 303, headers: { location: '/setup' } }))
    const id = h.request('GET', '/')
    await h.until(() => h.get(id).end)
    expect(h.get(id).status).toBe(303)
    expect(h.get(id).headers).toContainEqual(['location', '/setup'])
  })
})
