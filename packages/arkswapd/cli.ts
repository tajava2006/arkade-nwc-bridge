// arkswap-cli — the arkswapd operator CLI. A thin client: every command is
// one call to the running daemon's admin API (admin.ts), which owns the keys
// and the float lock. Runs inside the arkswapd container (the API listens on
// its 127.0.0.1); from the host: `docker exec -it arkswapd arkswap-cli …`.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'

interface Flags {
  config: string
  dryRun: boolean
  yes: boolean
  all: boolean
  force: boolean
  help: boolean
  feeRate?: number
  direction?: string
  state?: string
  limit?: number
  split?: number
}

interface Command {
  name: string
  usage: string
  summary: string
  details: string
  method: string
  params: (pos: string[], f: Flags) => Record<string, unknown>
  /** Moves money: show the plan, ask, then send (unless --dry-run / --yes). */
  spends?: boolean
}

const sats = (s: string | undefined, what: string): number => {
  if (s === undefined) throw new UsageError(`${what} required`)
  const clean = s.replace(/[_,]/g, '')
  if (!/^\d+$/.test(clean)) throw new UsageError(`${what} must be a whole number of sats, got ${s}`)
  return Number(clean)
}
const need = (s: string | undefined, what: string): string => {
  if (!s) throw new UsageError(`${what} required`)
  return s
}

class UsageError extends Error {}

const COMMANDS: Command[] = [
  {
    name: 'getinfo',
    usage: 'getinfo',
    summary: 'node overview: network, arkd/LND/chain backend, addresses, knobs, swap counts',
    details: `Shows what arkswapd is connected to and how it is set up:
  network, uptime
  arkd      url, signer pubkey, exit delay, dust (or the error reaching it)
  lnd       pubkey, version, height, synced (or the error)
  chain     the on-chain backend (bitcoind/esplora) and its tip, or null
  addresses ark = the float's top-up address, onchain = the fuel address
  knobs     the swap knobs in effect (config "swap" block)
  swaps     how many swaps sit in each state, per direction`,
    method: 'getinfo',
    params: () => ({}),
  },
  {
    name: 'balance',
    usage: 'balance',
    summary: 'what arkswapd holds: float (vtxos), fuel (onchain), LN channels, money in swaps',
    details: `ark
  spendable         coins that can be spent offchain right now
  recoverable       coins past their batch (swept/expired) — \`ark refresh\` brings them back
  unrolled          coins an unroll dragged on chain — swept to the fuel after the exit delay
  fundsReceivesNow  the part a dust+ receive opened now may use (batch outlives its T);
                    the largest single receive the float can fund is this total
onchain
  confirmed         the fuel address (pays unroll CPFPs; on-chain takes land here)
lightning           LND channel balance: local = what sends can pay out, remote = what
                    receives can take in
inSwaps             swaps not finished yet, count and sats, per direction`,
    method: 'balance',
    params: () => ({}),
  },
  {
    name: 'swaps',
    usage: 'swaps [--direction send|receive] [--state <state>] [--limit <n>]',
    summary: 'recent swaps, newest first (default 20)',
    details: `States — send: init funded ln_inflight claimed failed refund_wait cancelled
         receive: invoice_issued funded settled refund_wait refunded failed
"onchain" shows the on-chain enforcement stage when a swap went on chain.`,
    method: 'swaps',
    params: (_p, f) => ({ direction: f.direction, state: f.state, limit: f.limit }),
  },
  {
    name: 'swap',
    usage: 'swap <swap-id | payment-hash>',
    summary: 'one swap in full (the stored row)',
    details: 'Looks the swap up by id, or by its invoice payment hash.',
    method: 'swap',
    params: (p) => ({ id: need(p[0], 'swap id or payment hash') }),
  },
  {
    name: 'ark address',
    usage: 'ark address',
    summary: "the float's Ark address — top it up here",
    details: 'Send proceeds (amount + fee) land here too. Funding a receive spends from it.',
    method: 'ark.address',
    params: () => ({}),
  },
  {
    name: 'ark vtxos',
    usage: 'ark vtxos [--all]',
    summary: "the float's coins: value, state, batch expiry",
    details: `Live coins (spendable + recoverable), soonest expiry first. --all also reads the
whole history for coins an unroll put on chain (slower).
state: spendable | recoverable (needs a round: \`ark refresh\`) | unrolled (on chain)`,
    method: 'vtxos',
    params: (_p, f) => ({ all: f.all }),
  },
  {
    name: 'ark send',
    usage: 'ark send <ark-address> <sats> [--dry-run] [--yes]',
    summary: 'offchain send from the float to an Ark address',
    details: `Picks the float's coins itself (smallest first, never a sub-dust change) and
spends them in one offchain tx — no fee. The amount is at least dust. Runs under
the float lock, so it can't take a coin a receive is being funded with.
A smaller float means fewer receives it can fund.`,
    method: 'ark.send',
    params: (p) => ({ address: need(p[0], 'Ark address'), amount: sats(p[1], 'amount') }),
    spends: true,
  },
  {
    name: 'ark sweep',
    usage: 'ark sweep <ark-address> [--dry-run] [--yes]',
    summary: 'every spendable float coin to one Ark address, no change',
    details: `Sends the whole spendable float in one offchain tx. Recoverable coins (past their
batch) are not included — \`ark refresh\` first. Receives answer 503 until the float
is topped up again.`,
    method: 'ark.sweep',
    params: (p) => ({ address: need(p[0], 'Ark address') }),
    spends: true,
  },
  {
    name: 'ark offboard',
    usage: 'ark offboard <btc-address> <sats|all> [--dry-run] [--yes]',
    summary: 'collaborative exit: float → a bitcoin address, in a round',
    details: `Every coin (spendable and recoverable) joins one round; arkd's onchain-output intent
fee comes out of it (shown in the plan), the change returns as one coin. "all"
sends everything less that fee. An amount whose change would land under dust is
refused (the plan says how much fits). Takes a round — minutes, not seconds.`,
    method: 'ark.offboard',
    params: (p) => ({ address: need(p[0], 'bitcoin address'), amount: p[1] === 'all' ? 'all' : sats(p[1], 'amount (or all)') }),
    spends: true,
  },
  {
    name: 'ark refresh',
    usage: 'ark refresh [--all] [--split <n>]',
    summary: 'renew float coins in a round now (optionally reshaped into n coins)',
    details: `arkswapd renews on its own: every scanner pass, a coin with less batch life left
than the renewal threshold (≈3.1 days on mainnet — enough to keep funding VHTLC
receives) goes into a fresh batch, keeping the float's coin sizes. This runs that
now. --all renews every coin; arkd defers a round with no coin inside its expiry
gap, so --all on a fresh float is refused until one is close enough.
Recoverable (swept) coins come back on the same pass.
--split <n> makes the round's outputs n even coins instead (2–64; fewer when a
piece would be under dust). Receives spend whole coins, so the number of coins
is how many receives can be funded at once — reshape after an offboard, whose
change comes back as one coin: \`ark refresh --all --split 8\`.`,
    method: 'ark.refresh',
    params: (_p, f) => ({ all: f.all, split: f.split }),
  },
  {
    name: 'onchain address',
    usage: 'onchain address',
    summary: 'the fuel address (P2TR of the arkswapd key)',
    details: `Funds the CPFPs of an unroll arkswapd has to push, and receives what it takes on
chain (VHTLC claims/refunds, its own unrolled change). Keep some sats here —
empty, a deadline-bound unroll can't move.`,
    method: 'onchain.address',
    params: () => ({}),
  },
  {
    name: 'onchain utxos',
    usage: 'onchain utxos',
    summary: 'the fuel coins',
    details: 'With the bitcoind backend only confirmed coins are visible (scantxoutset).',
    method: 'onchain.utxos',
    params: () => ({}),
  },
  {
    name: 'onchain feerate',
    usage: 'onchain feerate',
    summary: "the backend's fee estimate (sat/vB, next ~2 blocks)",
    details: 'What onchain send/sweep use when --fee-rate is not given.',
    method: 'onchain.feerate',
    params: () => ({}),
  },
  {
    name: 'onchain send',
    usage: 'onchain send <btc-address> <sats> [--fee-rate <sat/vB>] [--dry-run] [--yes] [--force]',
    summary: 'send from the fuel wallet; change back to the fuel',
    details: `Largest coins first until the amount and the fee are covered. The fee is exact
(rate × the final tx's vsize); a change under dust joins the fee instead of a
change output. --fee-rate defaults to the backend estimate. Inputs signal RBF.
Refused while a swap is being enforced on chain with this fuel (--force overrides).`,
    method: 'onchain.send',
    params: (p, f) => ({ address: need(p[0], 'bitcoin address'), amount: sats(p[1], 'amount'), feeRate: f.feeRate, force: f.force }),
    spends: true,
  },
  {
    name: 'onchain sweep',
    usage: 'onchain sweep <btc-address> [--fee-rate <sat/vB>] [--dry-run] [--yes] [--force]',
    summary: 'everything on the fuel to one address, no change',
    details: `Every confirmed fuel coin in, one output: the total minus rate × vsize of exactly
that tx. The plan shows inputs, vsize, fee and the amount that arrives.
Leaves the fuel empty — fund it again before an unroll needs it.`,
    method: 'onchain.sweep',
    params: (p, f) => ({ address: need(p[0], 'bitcoin address'), feeRate: f.feeRate, force: f.force }),
    spends: true,
  },
]

const GROUPS: [string, string[]][] = [
  ['Info', ['getinfo', 'balance', 'swaps', 'swap']],
  ['Ark — the float (vtxos)', ['ark address', 'ark vtxos', 'ark send', 'ark sweep', 'ark offboard', 'ark refresh']],
  ['Onchain — the fuel wallet', ['onchain address', 'onchain utxos', 'onchain feerate', 'onchain send', 'onchain sweep']],
]

function usage(): string {
  const byName = new Map(COMMANDS.map((c) => [c.name, c]))
  const lines = [
    'arkswap-cli — operator CLI for arkswapd (Ark ⇄ Lightning atomic swap provider)',
    '',
    'Usage: arkswap-cli [--config <path>] <command> [args] [flags]',
    '       arkswap-cli help <command>        details for one command',
    '',
  ]
  for (const [title, names] of GROUPS) {
    lines.push(title)
    for (const n of names) {
      const c = byName.get(n)!
      lines.push(`  ${c.usage.replace(/\s*\[-[^\]]*\]/g, '').padEnd(40)} ${c.summary}`)
    }
    lines.push('')
  }
  lines.push(
    'Spending commands (send, sweep, offboard) print their plan and ask before sending.',
    '  --dry-run   print the plan, send nothing',
    '  --yes, -y   don\'t ask (needed when stdin is not a terminal)',
    '  --force     onchain: spend the fuel even while a swap is enforced on chain',
    '',
    'Global',
    '  --config <path>   arkswapd config (default /config/arkswapd.json): where the',
    '                    admin port and the cookie (next to dbPath) are',
    '',
    'Amounts are whole sats (10000, 10_000 or 10,000). Output is JSON.',
  )
  return lines.join('\n')
}

function commandHelp(c: Command): string {
  return [`arkswap-cli ${c.usage}`, '', `  ${c.summary}`, '', ...c.details.split('\n').map((l) => `  ${l}`)].join('\n')
}

function parse(argv: string[]): { words: string[]; flags: Flags } {
  const flags: Flags = { config: '/config/arkswapd.json', dryRun: false, yes: false, all: false, force: false, help: false }
  const words: string[] = []
  const value = (i: number, name: string) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${name} needs a value`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    switch (a) {
      case '--config': flags.config = value(i++, a); break
      case '--dry-run': flags.dryRun = true; break
      case '--yes': case '-y': flags.yes = true; break
      case '--all': flags.all = true; break
      case '--force': flags.force = true; break
      case '--help': case '-h': flags.help = true; break
      case '--fee-rate': {
        const v = Number(value(i++, a))
        if (!(v > 0)) throw new UsageError('--fee-rate must be a positive number (sat/vB)')
        flags.feeRate = v
        break
      }
      case '--direction': flags.direction = value(i++, a); break
      case '--state': flags.state = value(i++, a); break
      case '--split': {
        const v = Number(value(i++, a))
        if (!Number.isInteger(v) || v < 2) throw new UsageError('--split must be a whole number of coins ≥ 2')
        flags.split = v
        break
      }
      case '--limit': {
        const v = Number(value(i++, a))
        if (!Number.isInteger(v) || v < 1) throw new UsageError('--limit must be a positive whole number')
        flags.limit = v
        break
      }
      default:
        if (a.startsWith('-')) throw new UsageError(`unknown flag ${a}`)
        words.push(a)
    }
  }
  return { words, flags }
}

/** The command a word list names: one word, or a group and its subcommand. */
function lookup(words: string[]): { cmd: Command; rest: string[] } | undefined {
  const two = COMMANDS.find((c) => c.name === `${words[0]} ${words[1]}`)
  if (two) return { cmd: two, rest: words.slice(2) }
  const one = COMMANDS.find((c) => c.name === words[0])
  return one ? { cmd: one, rest: words.slice(1) } : undefined
}

function connection(configPath: string): { port: number; cookie: string } {
  let raw: { dbPath?: unknown; admin?: { port?: unknown } }
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (e) {
    throw new Error(`can't read the arkswapd config ${configPath} (${(e as Error).message}) — pass --config <path>`)
  }
  if (typeof raw.dbPath !== 'string') throw new Error(`${configPath} has no dbPath`)
  const port = typeof raw.admin?.port === 'number' ? raw.admin.port : 9011
  const cookiePath = join(dirname(raw.dbPath), 'arkswapd.cookie')
  let cookie: string
  try {
    cookie = readFileSync(cookiePath, 'utf8').trim()
  } catch {
    throw new Error(`no cookie at ${cookiePath} — is arkswapd running (it writes the cookie at boot)?`)
  }
  return { port, cookie }
}

async function call(conn: { port: number; cookie: string }, method: string, params: Record<string, unknown>): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(`http://127.0.0.1:${conn.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.cookie}` },
      body: JSON.stringify({ method, params }),
    })
  } catch {
    throw new Error(`arkswapd's admin API isn't answering on 127.0.0.1:${conn.port} — is arkswapd running in this container?`)
  }
  const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string }
  if (!res.ok || body.error) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.result
}

const print = (v: unknown) => console.log(JSON.stringify(v, null, 2))

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim())
  } finally {
    rl.close()
  }
}

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (e) {
    console.error(`arkswap-cli: ${(e as Error).message}\n\n${usage()}`)
    return 2
  }
  const { words, flags } = parsed
  if (words.length === 0 || words[0] === 'help') {
    const target = words[0] === 'help' && words.length > 1 ? lookup(words.slice(1)) : undefined
    if (words.length > 1 && !target) {
      console.error(`arkswap-cli: no command "${words.slice(1).join(' ')}"\n\n${usage()}`)
      return 2
    }
    console.log(target ? commandHelp(target.cmd) : usage())
    return words.length === 0 && !flags.help ? 2 : 0
  }
  const found = lookup(words)
  if (!found) {
    console.error(`arkswap-cli: no command "${words.join(' ')}" — see \`arkswap-cli help\``)
    return 2
  }
  if (flags.help) {
    console.log(commandHelp(found.cmd))
    return 0
  }
  let params: Record<string, unknown>
  try {
    params = found.cmd.params(found.rest, flags)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    console.error(`arkswap-cli: ${e.message}\n\nusage: arkswap-cli ${found.cmd.usage}`)
    return 2
  }
  try {
    const conn = connection(flags.config)
    if (!found.cmd.spends) {
      print(await call(conn, found.cmd.method, params))
      return 0
    }
    const plan = await call(conn, found.cmd.method, { ...params, dryRun: true })
    print(plan)
    if (flags.dryRun) return 0
    if (!flags.yes) {
      if (!process.stdin.isTTY) {
        console.error('arkswap-cli: not sending — stdin is not a terminal; pass --yes to send without asking')
        return 1
      }
      if (!(await confirm('Send this? [y/N] '))) {
        console.error('not sent')
        return 1
      }
    }
    print(await call(conn, found.cmd.method, params))
    return 0
  } catch (e) {
    console.error(`arkswap-cli: ${(e as Error).message}`)
    return 1
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
