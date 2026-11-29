# RECEIVE_DESIGN.md — bridge-native receive

> Lightning is the operator's own **arkswapd**, every amount: NWC `make_invoice`
> and the CLINK noffer both go through `issueInvoice` (`src/ln_receive.ts`), an
> atomic receive, 1:1 with no fee — dust+ on the VHTLC, below dust on the
> 4-leaf script (`packages/arkswap-core/PROTOCOL.md`). Until 2026-11 this was
> Boltz reverse swaps; that history is in the operator workspace's
> `archive/SOLVER_MIGRATION_PLAN.md`.

The bridge already *receives* through NWC `make_invoice`, but only on behalf of a
connected Nostr client. This is the design for the bridge's own dashboard receive
surface: the operator's wallet taking funds in over every rail, no NWC client in
the loop. Counterpart to [SEND_DESIGN.md](SEND_DESIGN.md); see
[DESIGN.md](DESIGN.md) for the surrounding architecture.

All SDK/protocol behavior below was verified against `@arkade-os/sdk` source
(function names cited; line numbers are version-specific, given as orientation,
not contract). Fee policy
cross-refs `FEE_MODEL.md`.

## 1. Decisions

- **Receive is a read/display surface, not an action tab.** Unlike send, receive
  has no amount input and no `max` reasoning: you're handing out static handles
  and letting the payer decide the amount. No inbound-liquidity concern at the
  client either (that's the swap provider's problem, not the receiver's).
- **Three static handles on the dashboard**, all fixed + copy + QR:
  1. **Ark address** (`wallet.getAddress()`) — offchain L2 deposits. Nothing to
     build; already shown.
  2. **CLINK noffer** — the Lightning rail. Already built (§3).
  3. **Onchain boarding address** (`wallet.getBoardingAddress()`) — onchain →
     VTXO via native onboarding (§4–§5).
- **No per-invoice LN UI.** We deliberately do *not* add an "enter amount → show
  bolt11 QR" flow. The bet is that CLINK becomes the norm and most wallets gain
  "pay a noffer" support; the payer scans the static noffer and names the amount.
  Keeps the dashboard a set of static handles, not a form.
- **Onchain receive = native boarding, not Boltz chain swap** (§4). Consistency
  with the operator-funds story: boarded funds consolidate into arkd's pool.
- **No pure onchain (non-Ark) receive yet.** A plain onchain address that stays
  onchain only matters for unilateral exit; build it then. This wallet is a fast
  L2 wallet — every deposit should become a VTXO.
- **All UI copy is English.**

## 2. Source → rail

| Source | Rail | Mechanism | Onchain txs / cost |
|---|---|---|---|
| Lightning | CLINK noffer (+ NIP-57 zaps) | noffer → kind-21001 → `issueInvoice` (atomic receive on arkswapd) → Ark | 0 onchain; no fee (1:1) |
| Ark address | offchain | `wallet.getAddress()` | instant, free |
| onchain BTC | **native boarding** | `wallet.getBoardingAddress()` → fund → settlement round | 2 onchain (fund + round) |

## 3. Lightning receive = CLINK noffer (built)

Implemented in [`src/clink/`](src/clink/). The CLINK SDK only ships the
*payer* half, so the receiver loop is ours.

- One static spontaneous-price offer (`offer id = "default"`), served under the
  **account key** (= the Ark wallet key; its pubkey is already inside the
  displayed Ark address, so exposing it as the offer pubkey leaks nothing new and
  needs no extra backup).
- noffer is minted from the operator's **current outbox relay [0]** at mint time
  and the encoded string is persisted (`clink_offer` table). On
  boot we decode the stored string and listen on the relay frozen into it — not
  the live outbox, which may have drifted. A noffer carries only one relay (spec
  TLV 1 is singular), so that single relay is the contact point; if it goes bad
  the operator regenerates by hand (dashboard shows its status). See
  [`offers.ts`](src/clink/offers.ts), [`nip19_offer.ts`](src/clink/nip19_offer.ts).
- Both responses (invoice and receipt) go to the relay the **request arrived
  on** — snapshotted into the handler for the invoice reply, persisted for the
  later receipt — never the "current" relay, so a regenerate/restart in between
  still reaches the payer.
- Flow: payer sends kind-21001 → we validate + `issueInvoice` (an atomic receive
  on arkswapd: a hold invoice for our preimage's hash) → reply bolt11 → once the
  swap settles locally, publish the CLINK Payment Receipt (kind 21001
  `{res:ok,preimage}`) — the preimage is ours from the start.
- The receipt info is persisted **before** the invoice goes out (table
  `clink_subdust_receipts`, keyed on the payment hash — named from when only
  sub-dust went this way; every amount does now), so a payment that settles
  while the bridge is down still gets its receipt: `reconcileClinkAcks` (boot +
  30 s) reads the local `atomic_swaps` row, publishes once it is `settled`, and
  deletes the row; a TTL drops never-paid ones.

### NIP-57 zaps (built)

A request may carry a kind-9734 zap request in its `zap` field. We validate it
(NIP-57 Appendix D), mint the invoice with `descriptionHash = SHA256(exact
zap-request string)` — a BOLT11 carries a description **or** a hash, and the
hash is what a 9735 verifier checks — and on settlement publish the kind-9735
receipt (Appendix E: public, plaintext, to the relays in the 9734's `relays`
tag, carrying that exact string as `description`), in
[`zap.ts`](src/clink/zap.ts). arkswapd passes the hash straight into the hold
invoice; this is why every receive goes to arkswapd (D10 — a solver's invoice
couldn't carry it). The CLINK receipt above is sent too, zap or not.

### 3a. How the receive itself works

Every amount, one path (`issueInvoice` → `driveAtomicReceive`,
[`atomic/receive.ts`](src/atomic/receive.ts)):

1. We generate the preimage and send only its hash; arkswapd issues a **hold**
   invoice against it. We reply with that bolt11.
2. The payer's HTLC is held → arkswapd funds the swap output from its float
   with exactly `a`.
3. We verify it locally before revealing anything — below dust the shared
   4-leaf output and arkswapd's presigned claim split, from dust up the VHTLC's
   terms (§3b).
4. We claim, which reveals the preimage; arkswapd settles the hold invoice with
   it (its harvester does this even if we never call `/receive/settle`).

Atomicity: either the preimage is out — then arkswapd can always settle, since
it sits in our claim — or no claim happens and T passes, arkswapd cancels the
hold and the payer is never debited. The guarantee doesn't rest on the ASP and
arkswapd being one operator; from dust up it holds even if they collude (§3b).
This is what makes a 21-sat zap receive work where other wallets refuse.

A sub-dust receive lands as a sub-dust vtxo (the `recoverable` balance bucket):
not spendable on its own until a settlement round folds it into a ≥ dust vtxo.
Expected, not a bug.

### 3b. LN receive of dust+: the VHTLC (F32, 2026-11)

Every LN receive is an atomic receive on arkswapd (D10); from dust up it rides
the SDK VHTLC with the bridge as receiver. Before the claim shows the preimage,
`checkReceiveBeforeClaim` holds arkswapd's offer to the timing inequalities
(R1: an on-chain claim can still beat T; R2: the funding batch outlives an
unroll; R4: the hold invoice's CLTV outlasts T and arkswapd's refund; C1/R5:
our leaf matures first; depth is a timing budget, not checked) — failing any, we never claim, no
preimage leaves, and the payer's HTLC times out back to them. The VHTLC is
vaulted before the claim. If the claim doesn't land — the VHTLC unrolled, or
arkd refusing it up to the R1 deadline — the exit engine claims on chain with
the preimage before T (EXIT_DESIGN §5b), and arkswapd settles from that claim.

## 4. Onchain onboarding: native boarding vs Boltz chain swap

Symmetric to send, two onchain→VTXO routes exist; we use **native boarding only**.

- **Native boarding** = fund `getBoardingAddress()`, then a settlement round
  pulls the boarding UTXO into the VTXO tree. **2 onchain txs**: the user's
  funding tx + the round commitment tx (the latter batches across participants).
- **Boltz chain swap (`btcToArk`)** = real and implemented in the SDK
  (`@arkade-os/boltz-swap` `arkade-swaps.ts` → `btcToArk` / `createChainSwap`
  `{to:"ARK",from:"BTC"}`). User funds a BTC lockup address (1 onchain), Boltz
  locks the Ark side offchain
  (VHTLC), user claims the VTXO offchain, **Boltz claims the BTC lockup onchain**
  (batched via `batchClaimInterval`, default `*/15 * * * *`). Also 2 onchain, plus
  a Boltz spread.

### Why native (and how this differs from offboard)

Onchain→VTXO is **inherently 2 onchain** on both routes — unlike VTXO→onchain,
where a cooperative offboard is 1 onchain and Boltz is 2 (so on *send* the native
route wins on tx-count; see [SEND_DESIGN.md §3](SEND_DESIGN.md)). On *receive*,
tx-count is a wash (2 vs 2) and batching is symmetric (round batches participants;
Boltz batches claims). Native still wins, for two other reasons:

1. **No Boltz spread** — native pays only miner fees + arkd onboarding intent fee
   (the operator's arkd charges nothing for onboarding — see `FEE_MODEL.md`).
2. **Funds-flow** — native consolidates the onchain BTC into **arkd's pool**
   (good for round operations, unilateral-exit backing, and liquidity), whereas
   Boltz puts the BTC in Boltz's own wallet and drains Boltz's Ark liquidity to
   hand out the VTXO.

So the deciding factor is the spread and where the onchain funds land.

UX consequence: an onchain deposit is **not instant** — it needs confirmations
and a settlement round before it shows as a VTXO. Surface it as "boarding /
pending round," not "received."

## 5. Why a fixed boarding address is safe (relative timelock)

The boarding output is a `DefaultVtxo.Script` (`@arkade-os/sdk`,
`src/script/default.ts`) — the same shape as a VTXO — with two tapleaves:

- **forfeit** = `Multisig(userPubKey, serverPubKey)` (2-of-2) → the cooperative
  path used to enter the settlement round.
- **exit** = `CSVMultisig(userPubKey, csvTimelock)` → user-alone reclaim after a
  timelock.

The exit timelock is **relative (CSV / `CHECKSEQUENCEVERIFY` / BIP-68
nSequence)**, sourced from the server's `ArkInfo.boardingExitDelay` (blocks if
`< 512`, else seconds), default 144 blocks ≈ 1 day. The boarding handler reuses
`DefaultVtxo.Script` with this delay (`contracts/handlers/boarding.ts`,
`wallet.ts` boarding tapscript).

Because the lock is *relative*, the address can be reused as a fixed handle:

- Each deposit's reclaim timer starts at **its own confirmation**. During that
  window only the forfeit (user+server) path is spendable, so the user can't
  RBF-grab a deposit before the round — the ASP only signs a legitimate round tx.
- An **absolute** lock (CLTV) would break this: once the fixed deadline passed,
  any new deposit to the reused address would be immediately user-spendable, so a
  fixed handle could be trolled. Relative locks have no such hole.
- If the ASP stops cooperating, funds are still safe (user reclaims after the
  delay). 2-of-2 means the ASP can never move the funds alone.

For our `SingleKey` wallet, `getBoardingAddress()` is deterministic → one fixed
address, ideal as a dashboard receive handle. (HD wallets can rotate boarding
addresses for privacy; we don't.)

Trade-off: address reuse leaks onchain privacy (deposits link together). Harmless
to fund safety (relative lock), and consistent with already reusing the Ark
address.

## 6. Ramp symmetry (send ↔ receive)

| | native (arkd) | Boltz chain swap | native edge |
|---|---|---|---|
| send: VTXO→onchain | offboard, **1 onchain**, arkd liquidity, needs round | `arkToBtc`, 2 onchain (BTC lockup + user claim) + spread | tx-count (1 vs 2) |
| receive: onchain→VTXO | boarding, 2 onchain (fund + round) | `btcToArk`, 2 onchain (user fund + Boltz claim) + spread | spread + funds land in arkd-wallet (tx-count is a wash) |

Chain swaps are HTLC-based, ~4 txs total (2 onchain + 2 offchain Ark-side),
atomic via preimage. The bridge has no chain-swap provider (its Lightning,
arkswapd, swaps against LN only), so native is also the only route there is.
