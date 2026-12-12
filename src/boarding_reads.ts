import type { Wallet } from '@arkade-os/sdk'

type BoardingCoins = Awaited<ReturnType<Wallet['getBoardingUtxos']>>

export interface BoardingReads {
  /**
   * The SDK's own read: throws when the chain source can't be read. For a
   * caller that must tell "no deposits" from "don't know" — the boarding
   * history watcher, which would otherwise record deposits as gone.
   */
  strict(): Promise<BoardingCoins>
}

// After a failed read, later reads skip the network for this long. Each read
// can otherwise sit out the SDK's 30 s deadline, and during an outage every
// balance read (NWC get_balance included) would.
const SKIP_AFTER_FAILURE_MS = 60_000

/**
 * Lets the wallet go on without its on-chain deposits when the chain source
 * (esplora) can't be read.
 *
 * The SDK reads the boarding address inside calls that have nothing else to
 * do with the chain: a no-arg settle() reads it before it picks a single
 * VTXO, getBalance() reads it alongside the VTXOs, the boot reads the
 * balance, and the SDK's own renewal poll (VtxoManager) reads it before it
 * renews the coins about to expire. One failed read failed all of them: no
 * refresh (manual, auto or the SDK's backstop), no balance, and a boot that
 * fell into the exit mode with the Ark server fine. The SDK reaches the
 * chain through two wallet methods — getBoardingUtxos() (settle, balance,
 * onboard) and getSelectableBoardingUtxoGroups() (the renewal poll) — so
 * own properties on the instance cover every caller; on failure they answer
 * none. The deposits wait on chain, where they are safe (their exit path is
 * the user's alone after the CSV delay), and join the next settle that can
 * see them.
 */
export function tolerateBoardingReads(
  wallet: Pick<Wallet, 'getBoardingUtxos' | 'getSelectableBoardingUtxoGroups'>,
  opts: {
    log?: (msg: string) => void
    now?: () => number
  } = {},
): BoardingReads {
  const strict = wallet.getBoardingUtxos.bind(wallet)
  const strictGroups = wallet.getSelectableBoardingUtxoGroups.bind(wallet)
  const log = opts.log ?? ((msg: string) => console.warn(msg))
  const now = opts.now ?? Date.now
  let failedAt: number | null = null

  const lenient = <T>(read: () => Promise<T[]>) => async (): Promise<T[]> => {
    if (failedAt !== null && now() - failedAt < SKIP_AFTER_FAILURE_MS) return []
    try {
      const out = await read()
      if (failedAt !== null) log('chain: on-chain deposits readable again')
      failedAt = null
      return out
    } catch (err) {
      if (failedAt === null) {
        const msg = err instanceof Error ? err.message : String(err)
        log(`chain: can't read on-chain deposits (${msg}) — going on without them`)
      }
      failedAt = now()
      return []
    }
  }
  wallet.getBoardingUtxos = lenient(strict)
  wallet.getSelectableBoardingUtxoGroups = lenient(strictGroups)
  return { strict }
}
