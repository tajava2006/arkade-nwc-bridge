import { afterEach, describe, expect, test } from 'bun:test'
import { HttpError } from '../../packages/arkswapd/api/http_error.ts'
import { startHttp, type SwapInfo } from '../../packages/arkswapd/http.ts'
import { createLogger } from '../../packages/arkswapd/log.ts'
import { checkSwapPairing } from '../../src/server_config'

// arkswapd's /v1/swap/info, read by the bridge's own /setup pairing check.

let server: ReturnType<typeof startHttp> | undefined
afterEach(() => server?.stop(true))

const serve = (info: () => Promise<SwapInfo>) => {
  server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, createLogger('error', () => {}), { info })
  return `http://127.0.0.1:${server.port}`
}

const SIGNER = '02' + '5a'.repeat(32)

describe('arkswapd /v1/swap/info', () => {
  test('serves the network and the Ark signer, and the bridge pairs on it', async () => {
    const base = serve(async () => ({ network: 'regtest', arkSignerPubkey: SIGNER }))
    expect(await (await fetch(`${base}/v1/swap/info`)).json()).toEqual({ network: 'regtest', arkSignerPubkey: SIGNER })
    expect(await checkSwapPairing(base, 'regtest', SIGNER)).toEqual({ ok: true })
  })

  // The Android bridge calls from https://appassets.androidplatform.net.
  test('any origin may read it: CORS on answers, errors and the preflight', async () => {
    server = startHttp({ http: { host: '127.0.0.1', port: 0 } } as never, createLogger('error', () => {}), {
      info: async () => ({ network: 'regtest', arkSignerPubkey: SIGNER }),
      send: {} as never,
    })
    const base = `http://127.0.0.1:${server.port}`
    const origin = { origin: 'https://appassets.androidplatform.net' }
    const info = await fetch(`${base}/v1/swap/info`, { headers: origin })
    expect(info.headers.get('access-control-allow-origin')).toBe('*')

    const pre = await fetch(`${base}/v1/swap/send/init`, {
      method: 'OPTIONS',
      headers: { ...origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe('*')
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST')
    expect(pre.headers.get('access-control-allow-headers')).toBe('*')

    const bad = await fetch(`${base}/v1/swap/send/init`, { method: 'POST', headers: origin, body: 'not json' })
    expect(bad.status).toBe(400)
    expect(bad.headers.get('access-control-allow-origin')).toBe('*')

    const missing = await fetch(`${base}/v1/nope`, { headers: origin })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('access-control-allow-origin')).toBe('*')
  })

  test('arkd unreachable → 503, and the bridge refuses to pair', async () => {
    const base = serve(async () => {
      throw new HttpError(503, 'arkd unreachable: connection refused')
    })
    const res = await fetch(`${base}/v1/swap/info`)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toContain('arkd unreachable')
    expect((await checkSwapPairing(base, 'regtest', SIGNER)).ok).toBe(false)
  })
})
