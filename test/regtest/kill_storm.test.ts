import '../../src/polyfills'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { SimplePool } from 'nostr-tools/pool'
import { finalizeEvent, type NostrEvent } from 'nostr-tools/pure'
import { isTerminal, SwapDirection, type AtomicSwapState } from 'arkswap-core'
import { decryptContent, encryptContent } from '../../src/nostr/crypto'

// APP_DESIGN.md §8.2: Android ends the engine with SIGKILL, no teardown, far
// more often than a desktop. The real bridge process on the regtest-swap
// harness, paying and receiving over NIP-47, is killed with SIGKILL mid-swap —
// half the rounds the moment the bridge has written a chosen swap state (a
// pay's NWC row, init, funded, ln_inflight; a receive's funded, claimed), the
// rest at a random time within a swap's span — sometimes again during the
// restart's own reconcile. After every round the money invariants are
// checked against Lightning's own record (lnd-peer, the other end of every
// payment):
//
//   - a payment lnd-peer saw complete is a settled row, with the preimage
//     that hashes to it; one it didn't is no row, or a failed/expired one
//   - no row is left pending
//   - the wallet balance is the starting balance plus what the settled rows
//     say moved, fees included — nothing lost, nothing paid twice
//
//   eval "$(test-script/regtest-swap.sh env)" && bun test test/regtest/kill_storm.test.ts
//   KILL_STORM_ROUNDS=… KILL_STORM_SEED=… to vary or replay a run.

const ARKD = process.env.REGTEST_ARKD_URL ?? 'http://localhost:7070'
const ESPLORA = process.env.REGTEST_ESPLORA_URL ?? 'http://localhost:3000/api'
const ARKSWAPD_URL = process.env.ARKSWAPD_URL
const RELAY = process.env.REGTEST_NOSTR_RELAY ?? 'ws://localhost:7777'
const ROUNDS = Number(process.env.KILL_STORM_ROUNDS ?? 8)
const SEED = Number(process.env.KILL_STORM_SEED ?? Math.floor(Math.random() * 2 ** 31))
const PORT = 4300 + Math.floor(Math.random() * 600)
const BASE = `http://127.0.0.1:${PORT}`
const ENTRY = resolve(import.meta.dir, '../../src/index.ts')

// mulberry32: a run is replayable from its seed.
const rng = (() => {
  let a = SEED >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
})()
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!

const sh = (container: string, ...args: string[]) =>
  execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => !l.includes('WARN'))
    .join('\n')
    .trim()
const peer = (...a: string[]): any => JSON.parse(sh('lnd-peer', 'lncli', '--network=regtest', ...a))
const sha256 = (h: string) => createHash('sha256').update(Buffer.from(h, 'hex')).digest('hex')
const waitFor = async <T,>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 120_000): Promise<T> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    let v: T | undefined
    try {
      v = await fn()
    } catch {
      v = undefined
    }
    if (v !== undefined && v !== false) return v as T
    await Bun.sleep(1000)
  }
  throw new Error(`timeout waiting for ${what}`)
}
const form = async (path: string, fields: Record<string, string>) =>
  fetch(`${BASE}${path}`, { method: 'POST', headers: { origin: BASE }, body: new URLSearchParams(fields), redirect: 'manual' })
const page = async (path: string) => (await fetch(`${BASE}${path}`)).text()

interface Row {
  type: 'incoming' | 'outgoing'
  payment_hash: string
  amount_msat: number
  fees_paid_msat: number | null
  state: string
  preimage: string | null
}

interface Round {
  n: number
  kind: 'pay' | 'receive'
  sats: number
  /** What the first kill aimed at: a swap state, or a delay. */
  aim: string
  kills: string[]
  hash: string
  /** NWC row / swap state as the bridge left them at the first kill. */
  atKill?: string
  interrupted?: boolean
  outcome?: string
}

// Where a kill hurts: after the bridge committed to a swap, before it finished.
const PAY_AIMS = ['nwc-row', 'init', 'funded', 'ln_inflight'] as const
const RECEIVE_AIMS = ['funded', 'claimed'] as const

describe.skipIf(!ARKSWAPD_URL)('kill storm: SIGKILL the bridge mid-swap, restart, check the money', () => {
  let bridge: ChildProcess | null = null
  let runtime: string
  let logPath: string
  let dbPath: string
  const pool = new SimplePool()
  const client = { sk: new Uint8Array(32) }
  let service = ''
  let startMsat = 0
  const rounds: Round[] = []
  const payers: ChildProcess[] = []

  const rows = (): Row[] => {
    const db = new Database(dbPath, { readonly: true })
    try {
      return db.query<Row, []>('SELECT type, payment_hash, amount_msat, fees_paid_msat, state, preimage FROM transactions').all()
    } finally {
      db.close()
    }
  }
  const rowFor = (hash: string) => rows().find((r) => r.payment_hash === hash)
  const swapFor = (hash: string): { direction: SwapDirection; state: AtomicSwapState } | undefined => {
    const db = new Database(dbPath, { readonly: true })
    try {
      return (
        db
          .query<{ direction: SwapDirection; state: AtomicSwapState }, [string]>(
            'SELECT direction, state FROM atomic_swaps WHERE payment_hash = ?',
          )
          .get(hash) ?? undefined
      )
    } finally {
      db.close()
    }
  }

  const start = async () => {
    const out = openSync(logPath, 'a')
    bridge = spawn(process.execPath, [ENTRY], { cwd: runtime, stdio: ['ignore', out, out] })
    await waitFor('the web server', async () => ((await fetch(`${BASE}/`, { redirect: 'manual' })).status ? true : undefined), 90_000)
  }
  const kill = async () => {
    const b = bridge
    if (!b || b.exitCode !== null) return
    const exited = new Promise((r) => b.once('exit', r))
    b.kill('SIGKILL')
    await exited
    bridge = null
  }
  const ready = () => waitFor('ready mode', async () => ((await page('/')).includes('Dashboard') ? true : undefined), 120_000)

  const request = (method: string, params: Record<string, unknown>) =>
    finalizeEvent(
      {
        kind: 23194,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['p', service],
          ['encryption', 'nip44_v2'],
        ],
        content: encryptContent('nip44_v2', client.sk, service, JSON.stringify({ method, params })),
      },
      client.sk,
    )
  /** Publish without waiting for an answer: the bridge may be dead before it gives one. */
  const fire = async (method: string, params: Record<string, unknown>) => {
    await Promise.allSettled(pool.publish([RELAY], request(method, params)))
  }
  const nwc = async (method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<any> => {
    const req = request(method, params)
    const answer = new Promise<NostrEvent>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`no answer to ${method}`)), timeoutMs)
      const sub = pool.subscribeMany([RELAY], { kinds: [23195], '#e': [req.id] }, {
        onevent: (e) => {
          clearTimeout(timer)
          sub.close()
          res(e)
        },
      })
    })
    await Bun.sleep(300)
    await Promise.allSettled(pool.publish([RELAY], req))
    return JSON.parse(decryptContent('nip44_v2', client.sk, service, (await answer).content))
  }

  /**
   * The kills for one round: one mid-swap, sometimes a second during the
   * restart's reconcile. An aimed kill polls the bridge's own database and
   * fires as soon as the state is written — or at the first later state
   * seen, if the swap ran past it between two polls.
   */
  const storm = async (round: Round, windowMs: number) => {
    const t0 = Date.now()
    if (rng() < 0.5) {
      const aim = pick(round.kind === 'pay' ? PAY_AIMS : RECEIVE_AIMS)
      round.aim = aim
      const until = Date.now() + 60_000
      while (Date.now() < until) {
        const swap = swapFor(round.hash)
        if (aim === 'nwc-row' ? rowFor(round.hash) : swap && (swap.state === aim || isTerminal(swap.direction, swap.state))) break
        if (swap && aim !== 'nwc-row' && !isTerminal(swap.direction, swap.state) && order(round.kind, swap.state) > order(round.kind, aim)) break
        await Bun.sleep(15)
      }
    } else {
      const ms = Math.floor(rng() * windowMs)
      round.aim = `${ms} ms`
      await Bun.sleep(ms)
    }
    await kill()
    round.kills.push(`${Date.now() - t0} ms`)
    // The database as the bridge left it — nothing writes to it now.
    const row = rowFor(round.hash)
    const swap = swapFor(round.hash)
    round.atKill = `${row?.state ?? 'no row'}/${swap?.state ?? 'no swap'}`
    round.interrupted = !row || row.state === 'pending' || (swap !== undefined && !isTerminal(swap.direction, swap.state))
    await start()
    if (rng() < 0.4) {
      const second = Math.floor(rng() * 4000)
      await Bun.sleep(second)
      await kill()
      round.kills.push(`restart+${second} ms`)
      await start()
    }
    await ready()
  }
  const order = (kind: Round['kind'], state: string): number =>
    (kind === 'pay' ? ['init', 'funded', 'ln_inflight', 'claimed'] : ['init', 'invoice_issued', 'funded', 'claimed', 'settled']).indexOf(state)

  // What lnd-peer says happened. Pay: its invoice. Receive: its payment.
  const invoiceState = (hash: string): string => peer('lookupinvoice', hash).state
  const paymentStatus = (hash: string): string | undefined =>
    (peer('listpayments', '--include_incomplete').payments as { payment_hash: string; status: string }[]).find(
      (p) => p.payment_hash === hash,
    )?.status

  /**
   * Waits until both ends agree and stay agreed, then asserts the round's
   * invariant. "No row" is final only after a quiet spell: the bridge
   * subscribes from its boot time, so a request it never stored before a
   * kill is not served later (the client would retry). A pending row
   * resolves within a reconcile tick (30 s) or two — except a send killed at
   * 'init', before its funding was submitted: the reconciler waits
   * UNFUNDED_GRACE_MS (10 min, src/atomic/send.ts) for the indexer before it
   * declares the funding never landed and fails the row. Hence 12 minutes.
   */
  const settle = async (round: Round) => {
    let stableSince = 0
    let last = ''
    const verdict = await waitFor(
      `round ${round.n} (${round.kind} ${round.sats} sat) to converge`,
      () => {
        const row = rowFor(round.hash)
        const ln = round.kind === 'pay' ? invoiceState(round.hash) : (paymentStatus(round.hash) ?? 'NONE')
        const lnDone = round.kind === 'pay' ? ln === 'SETTLED' || ln === 'OPEN' || ln === 'CANCELED' : ln === 'SUCCEEDED' || ln === 'FAILED' || ln === 'NONE'
        const rowDone = !row || row.state !== 'pending'
        const now = `${ln}/${row?.state ?? 'none'}`
        if (!lnDone || !rowDone) {
          stableSince = 0
          return undefined
        }
        if (now !== last) {
          last = now
          stableSince = Date.now()
        }
        return Date.now() - stableSince >= 20_000 ? { ln, row } : undefined
      },
      720_000,
    )
    round.outcome = `${verdict.ln}/${verdict.row?.state ?? 'no row'}`
    const { ln, row } = verdict
    const lnPaid = ln === 'SETTLED' || ln === 'SUCCEEDED'
    if (lnPaid) {
      expect(row?.state).toBe('settled')
      expect(sha256(row!.preimage!)).toBe(round.hash)
    } else {
      expect(row === undefined || row.state === 'failed' || row.state === 'expired').toBe(true)
    }
  }

  beforeAll(async () => {
    console.log(`kill storm: seed ${SEED}, ${ROUNDS} rounds`)
    runtime = mkdtempSync(join(tmpdir(), 'bridge-killstorm-'))
    mkdirSync(join(runtime, 'data'))
    dbPath = join(runtime, 'data', 'bridge.sqlite')
    logPath = join(runtime, 'bridge.log')
    writeFileSync(
      join(runtime, 'data', 'config.json'),
      JSON.stringify({
        network: 'regtest',
        arkServerUrl: ARKD,
        esploraUrls: [ESPLORA],
        httpPort: PORT,
        dbPath: './data/bridge.sqlite',
        nostrRelays: [RELAY],
        lightning: { arkswapdUrl: ARKSWAPD_URL },
      }),
    )
    console.log(`kill storm: runtime ${runtime}`)
    await start()
    const r = await form('/setup', { mode: 'paste', nsec: randomBytes(32).toString('hex'), server_choice: 'hoppe' })
    expect([200, 303]).toContain(r.status)
    await ready()

    const created = await (await form('/connections/new', { label: 'kill-storm' })).text()
    const uri = created.match(/nostr\+walletconnect:\/\/[^"'<\s]+/)![0].replace(/&amp;/g, '&')
    const u = new URL(uri.replace('nostr+walletconnect://', 'http://'))
    service = u.hostname
    client.sk = Uint8Array.from(Buffer.from(u.searchParams.get('secret')!, 'hex'))

    const ark = (await page('/')).match(/tark1[02-9ac-hj-np-z]{50,}/)![0]
    for (const amount of [30_000, 8_000]) {
      const note = sh('arkd', 'arkd', 'note', '--amount', String(amount + 1000))
      sh('arkd', 'ark', 'redeem-notes', '-n', note, '--password', 'secret')
      sh('arkd', 'ark', 'send', '--to', ark, '--amount', String(amount), '--password', 'secret')
    }
    startMsat = await waitFor('the wallet funded', async () => {
      const b = await nwc('get_balance', {}, 15_000)
      return b.result?.balance >= 38_000_000 ? (b.result.balance as number) : undefined
    }, 120_000)
  }, 400_000)

  afterAll(async () => {
    for (const p of payers) p.kill()
    await kill()
    pool.close([RELAY])
    console.log(`kill storm: seed ${SEED}`)
    for (const r of rounds) {
      console.log(
        `  #${r.n} ${r.kind} ${r.sats} sat, aim ${r.aim}, kills ${r.kills.join(' + ')}, at kill ${r.atKill}` +
          `${r.interrupted ? ' (mid-swap)' : ''} → ${r.outcome ?? '?'}`,
      )
    }
  })

  test(
    'every round converges to what Lightning saw, and the balance adds up',
    async () => {
      for (let n = 1; n <= ROUNDS; n++) {
        const kind = n % 2 === 1 ? 'pay' : 'receive'
        // Both scripts: below dust the 4-leaf, above it the VHTLC.
        const sats = pick(kind === 'pay' ? [150, 1_200, 3_000] : [150, 1_500, 4_000])
        const round: Round = { n, kind, sats, aim: '', kills: [], hash: '' }
        rounds.push(round)
        if (kind === 'pay') {
          const inv = peer('addinvoice', '--amt', String(sats), '--memo', `kill-storm ${n}`)
          round.hash = inv.r_hash
          await fire('pay_invoice', { invoice: inv.payment_request })
          await storm(round, 1_500)
        } else {
          const made = await nwc('make_invoice', { amount: sats * 1000, description: `kill-storm ${n}` })
          expect(made.error ?? null).toBeNull()
          round.hash = made.result.payment_hash
          payers.push(
            spawn('docker', ['exec', 'lnd-peer', 'lncli', '--network=regtest', 'payinvoice', '--force', made.result.invoice], {
              stdio: 'ignore',
            }),
          )
          await storm(round, 3_000)
        }
        await settle(round)
        console.log(
          `kill storm: #${n} ${kind} ${sats} sat, aim ${round.aim}, kills ${round.kills.join(' + ')}, ` +
            `at kill ${round.atKill}${round.interrupted ? ' (mid-swap)' : ''} → ${round.outcome}`,
        )
      }

      // A storm that only ever hit finished swaps proved nothing.
      const hit = rounds.filter((r) => r.interrupted)
      console.log(`kill storm: ${hit.length}/${rounds.length} rounds killed mid-swap`)
      expect(hit.length).toBeGreaterThan(0)

      const all = rows()
      expect(all.filter((r) => r.state === 'pending')).toEqual([])
      // A failed pay must stay unpaid on Lightning: nothing paid after the row gave up.
      for (const r of all.filter((x) => x.type === 'outgoing' && x.state !== 'settled')) {
        expect(invoiceState(r.payment_hash)).not.toBe('SETTLED')
      }
      const moved = all
        .filter((r) => r.state === 'settled')
        .reduce((sum, r) => sum + (r.type === 'incoming' ? r.amount_msat - (r.fees_paid_msat ?? 0) : -(r.amount_msat + (r.fees_paid_msat ?? 0))), 0)
      const expected = startMsat + moved
      let seen = 0
      await waitFor(
        'the balance to add up',
        async () => {
          seen = (await nwc('get_balance', {}, 15_000)).result?.balance
          return seen === expected ? true : undefined
        },
        120_000,
      ).catch(() => {})
      expect(seen).toBe(expected)
    },
    ROUNDS * 15 * 60_000,
  )
})
