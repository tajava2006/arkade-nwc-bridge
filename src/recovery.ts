import { schnorr } from '@noble/curves/secp256k1.js'
import { WIF, p2tr } from '@scure/btc-signer'
import { getNetwork } from '@arkade-os/sdk'
import { getPublicKey, nip19 } from 'nostr-tools'
import type { Network } from './defaults'
import { withChecksum } from './lib/descriptor'

// The account key in the two forms a person can take elsewhere. One
// derivation for the desktop scripts (scripts/show-*.ts) and the Backup tab's
// pages (APP_DESIGN.md §5.4), notes included, so the two never drift.

export interface NostrKey {
  npub: string
  nsec: string
}

export function nostrKey(privateKey: Uint8Array): NostrKey {
  return { npub: nip19.npubEncode(getPublicKey(privateKey)), nsec: nip19.nsecEncode(privateKey) }
}

export const NOSTR_KEY_NOTES: readonly string[] = [
  'Anyone with the nsec controls every sat in this wallet — and it doubles as a full nostr identity. ' +
    'Back it up offline, or import it into a phone nostr signer (Amber on Android, Clave on iOS) ' +
    'so the same identity is usable across nostr apps.',
]

export interface BitcoinKey {
  /** Where the exit engine sweeps to. */
  address: string
  wif: string
  /** tr(WIF) with its checksum: Bitcoin Core's derivation of that address. */
  descriptor: string
}

// Escape hatch #1 for funds after a unilateral exit: the sweep lands on the
// key-path P2TR of this same key (ts-sdk OnchainWallet: p2tr(xonly), no
// script tree), which any descriptor wallet derives from tr(KEY) — no bridge
// software needed.
export function bitcoinKey(privateKey: Uint8Array, network: Network): BitcoinKey {
  const net = getNetwork(network)
  const address = p2tr(schnorr.getPublicKey(privateKey), undefined, net).address
  if (!address) throw new Error('no P2TR address for this key')
  const wif = WIF(net).encode(privateKey)
  return { address, wif, descriptor: withChecksum(`tr(${wif})`) }
}

export const BITCOIN_KEY_NOTES: readonly string[] = [
  'Sparrow: File → New Wallet → paste the descriptor (Edit → Descriptor).',
  'Bitcoin Core: importdescriptors with the descriptor above and "timestamp": <unix time before your ' +
    'first exit sweep> — a rescan runs automatically; funds appear when it finishes.',
  'Wallets without taproot descriptor support (e.g. Electrum) will not find these coins; pick one that has it.',
  'This is the SAME key as the nsec: whatever wallet you import it into now also holds your nostr identity. ' +
    'Treat that device accordingly, and prefer sweeping onward to a fresh cold wallet.',
]
