import { afterAll, describe, expect, test } from 'bun:test'
import { RestArkProvider, resolveEventSource, type EventSourceFactory } from '@arkade-os/sdk'
import { withIdleWatchdog } from '../../src/lib/sse_watchdog'

// APP_DESIGN.md §7.2: a stream that stops delivering is closed with the same
// error a dropped connection raises, so the SDK's own reconnect takes over.

function fakeSource() {
  const target = new EventTarget()
  let closed = 0
  const factory: EventSourceFactory = () => ({
    addEventListener: (t, l) => target.addEventListener(t, l as EventListener),
    removeEventListener: (t, l) => target.removeEventListener(t, l as EventListener),
    close: () => void closed++,
  })
  return { factory, emit: () => target.dispatchEvent(new MessageEvent('message', { data: '{}' })), closed: () => closed }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('SSE idle watchdog', () => {
  test('silence past the limit closes the source and raises error; events keep it open', async () => {
    const fake = fakeSource()
    const idle: string[] = []
    const es = withIdleWatchdog(fake.factory, 60, (u) => idle.push(u))('http://ark/v1/x')
    let errors = 0
    es.addEventListener('error', () => void errors++)
    for (let i = 0; i < 4; i++) {
      await sleep(30)
      fake.emit()
    }
    expect(errors).toBe(0)
    await sleep(100)
    expect(errors).toBe(1)
    expect(fake.closed()).toBe(1)
    expect(idle).toEqual(['http://ark/v1/x'])
  })

  test('a source closed by its reader never fires', async () => {
    const fake = fakeSource()
    const es = withIdleWatchdog(fake.factory, 30)('http://ark/v1/x')
    let errors = 0
    es.addEventListener('error', () => void errors++)
    es.close()
    await sleep(80)
    expect(errors).toBe(0)
  })

  // The real path: the SDK's own reader over a server that sends one
  // heartbeat and then goes silent with the socket still open.
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"result":{"heartbeat":{}}}\n\n'))
            // …and never anything again, never closed.
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  })
  afterAll(() => server.stop(true))

  test("a silent stream ends the SDK's iterator with the error it reconnects on", async () => {
    const provider = new RestArkProvider(`http://127.0.0.1:${server.port}`, {
      eventSource: withIdleWatchdog(resolveEventSource(), 150),
    })
    const started = Date.now()
    const stream = provider.getTransactionsStream(new AbortController().signal)
    const outcome = await (async () => {
      try {
        for await (const _ of stream) {
          // heartbeats are filtered out by the SDK
        }
        return 'ended'
      } catch (err) {
        return (err as Error).name
      }
    })()
    expect(outcome).toBe('EventSourceError')
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
