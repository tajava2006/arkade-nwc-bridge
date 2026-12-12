import { describe, expect, test } from 'bun:test'
import { EsploraProvider, RestOperatorProvider } from '@arkade-os/sdk'

import { createInfraHealth, observeCalls, unreachable } from '../../src/infra_health'
import { renderInfraFragment } from '../../src/web/views/infra'

describe('createInfraHealth', () => {
  test('one failed call is a blip; two in a row is down; one answer is up', () => {
    const h = createInfraHealth(() => 100)
    const changes: string[] = []
    h.onChange((s) => changes.push(s.chain.state))
    h.observe('chain', false, new Error('blip'))
    expect(h.snapshot().chain.state).toBe('unknown')
    h.observe('chain', true)
    h.observe('chain', false, new Error('a'))
    h.observe('chain', false, new Error('b'))
    expect(h.snapshot().chain).toMatchObject({ state: 'down', error: 'b', since: 100 })
    h.observe('chain', true)
    expect(changes).toEqual(['up', 'down', 'up'])
  })

  test("'off' stays off whatever the calls say", () => {
    const h = createInfraHealth()
    h.set('lightning', 'off')
    h.observe('lightning', true)
    expect(h.snapshot().lightning.state).toBe('off')
  })

  test('the endpoint survives state changes', () => {
    const h = createInfraHealth()
    h.setEndpoint('ark', 'https://ark.example.com/')
    h.set('ark', 'down', 'boot failed')
    h.observe('ark', true)
    expect(h.snapshot().ark).toMatchObject({ endpoint: 'ark.example.com', state: 'up' })
  })
})

describe('unreachable', () => {
  test('5xx and 429 by status, network failures by the SDK, refusals not', () => {
    expect(unreachable({ status: 503 })).toBe(true)
    expect(unreachable({ status: 429 })).toBe(true)
    expect(unreachable({ status: 404 })).toBe(false)
    expect(unreachable(new Error('INTENT_DEFERRED'))).toBe(false)
  })
})

describe('observeCalls', () => {
  // A real local server, so the SDK's own fetch and error classes are what we judge.
  const serve = (status: number) =>
    Bun.serve({ port: 0, fetch: () => new Response(status === 200 ? '[]' : 'nope', { status }) })

  test('esplora: an answer is up, a 503 is unreachable, a refused connection too', async () => {
    const seen: boolean[] = []
    const ok = serve(200)
    const p = new EsploraProvider(`http://127.0.0.1:${ok.port}`)
    observeCalls(p, (up) => seen.push(up))
    await p.getCoins('bc1qx')
    ok.stop(true)

    const bad = serve(503)
    const q = new EsploraProvider(`http://127.0.0.1:${bad.port}`)
    observeCalls(q, (up) => seen.push(up))
    await q.getCoins('bc1qx').catch(() => {})
    bad.stop(true)

    const gone = new EsploraProvider(`http://127.0.0.1:${bad.port}`)
    observeCalls(gone, (up) => seen.push(up))
    await gone.getCoins('bc1qx').catch(() => {})
    expect(seen).toEqual([true, false, false])
  })

  test('ark: a 502 from the proxy in front of a dead server is unreachable', async () => {
    const seen: boolean[] = []
    const proxy = serve(502)
    const p = new RestOperatorProvider(`http://127.0.0.1:${proxy.port}`)
    observeCalls(p, (up) => seen.push(up))
    await p.getInfo().catch(() => {})
    proxy.stop(true)
    expect(seen).toEqual([false])
  })

  test('one failure climbing through two wrapped methods reports once', async () => {
    class P {
      async inner(): Promise<never> {
        throw Object.assign(new Error('down'), { status: 503 })
      }
      async outer(): Promise<void> {
        await this.inner()
      }
    }
    const p = new P()
    const seen: boolean[] = []
    observeCalls(p, (up) => seen.push(up))
    await p.outer().catch(() => {})
    expect(seen).toEqual([false])
  })
})

describe('renderInfraFragment', () => {
  test('says what stops only for a service that is down', () => {
    const h = createInfraHealth(() => 1_700_000_000)
    h.observe('ark', true)
    h.set('lightning', 'off')
    h.set('chain', 'down', 'Failed to fetch UTXOs: (503)')
    const out = renderInfraFragment(h.snapshot()).value
    expect(out).toContain('● up')
    expect(out).toContain('not set — Ark only')
    expect(out).toContain('New on-chain deposits aren&#39;t seen')
    expect(out).not.toContain('Sending, receiving, Lightning and refresh are stopped')
  })
})
