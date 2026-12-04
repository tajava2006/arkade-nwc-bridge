# arkswap protocol

How an Ark vtxo and a Lightning payment are swapped atomically between the
swap provider (**arkswapd**) and its client (the **bridge**). This is the
current design; `src/` here implements it and both ends import it, so the
client and the server cannot disagree on a script or a deadline. The record of
how it got here (the Boltz fork, the 4-leaf epic, F32) is in
`docs/archive/` and the operator workspace's archive.

## Roles

| | sender (funds the swap output) | receiver (claims it with the preimage) | server |
|---|---|---|---|
| **send** (Ark → LN) | the user (bridge) | arkswapd | arkd's signer |
| **receive** (LN → Ark) | arkswapd (its float) | the user (bridge) | arkd's signer |

- The preimage: on a send the LN payee holds it — arkswapd only gets it by
  paying. On a receive the user makes it — arkswapd only gets it when the user
  claims.
- Amounts: a send's swap output is `a + fee` (fee = `ceil(a × sendFeePercent)`,
  0.5% on mainnet, frozen at init, routing paid out of it); a receive's is `a`
  (1:1, no fee).
- **Which script** (`usesVhtlc`, the same function on both sides): a send uses
  the VHTLC when `a + fee ≥ dust`, a receive when `a ≥ dust`. Below that, the
  4-leaf script — a VHTLC output below dust can't exist.

## The VHTLC (dust and above)

The SDK's standard 6-leaf VHTLC (`buildVhtlc`), with these roles in our code
(`roleLeaves`, `swap_script.ts`):

| leaf | spent by | our role name |
|---|---|---|
| claim | receiver + server + preimage | `claim` |
| refund | sender + receiver + server | `cancel` — the cooperative unwind |
| refundWithoutReceiver | sender + server, CLTV T | `refund` — the T refund |
| unilateralClaim | receiver + preimage, CSV d_c | `uclaim` |
| unilateralRefund | sender + receiver, CSV d_r | (no attack runs through it; d_r = d_s) |
| unilateralRefundWithoutReceiver | sender alone, CSV d_s | `uexit` |

Both sides have a leaf of their own on chain, and **d_c < d_s**: if the output
ever goes on chain, whoever holds the preimage claims before the sender's lone
leaf matures. No presigned transactions.

**Send.** `init` (invoice) → arkswapd answers T and the three delays → the
bridge checks them (`checkSendOffer`: CSVs ≥ arkd's exit delay and multiples
of 512 s, T within the 96 h it accepts, d_s not above what it would itself
set) → funds the VHTLC with `a + fee` from coins whose batch outlives T by an
unroll (`sendFundingMinLifeSecs`), change in the funding tx (0 or ≥ dust) →
`fund` → arkswapd verifies the output, pays with `cltvLimit` bounded by T,
claims with the preimage. LN failure → the cooperative cancel (arkswapd signs
only once its LND says the payment is dead — never on "no answer").

**Receive.** The bridge makes P and sends H → arkswapd issues a hold invoice
(final CLTV per R4) → the payer's HTLC is held → arkswapd funds the VHTLC with
`a` from its float (coins whose batch outlives T by an unroll) → the bridge
checks it **before P leaves** (`checkReceiveBeforeClaim`: the CSVs, R1, R2,
C1) and vaults the VHTLC's proofs → claims offchain with P → arkswapd settles
the HTLC with P. Failing any check, the bridge never claims: no P out, the
HTLC times out, the payer is refunded.

## The 4-leaf shared vtxo (below dust)

| leaf | spent by | |
|---|---|---|
| claim | F + C + server + preimage | the claim split, presigned by F |
| cancel | F + C + server | cooperative unwind, no timelock |
| refund | F + server, CLTV T | T refund |
| uexit | F alone, CSV E | unilateral exit |

F = funder (sender), C = claimer (receiver). F funds the shared output alone,
whole-input (`V′ ≥ a + fee + dust`, smallest coins first) and presigns the claim
pair (checkpoint + ark tx) splitting it into `{C: a (+fee), F: V′ − …}`. A
sub-dust piece of the split is an ordinary Ark sub-dust vtxo (OP_RETURN,
recoverable); only the shared output and the refund path must be ≥ dust.

**The claimer has no path of its own on chain.** A funder who unrolls the
shared output mid-payment takes it back through `uexit` after the LN payment
went through — the claimer loses up to `a`, which is under dust and less than
the unroll's own CPFPs. Accepted for this range; the reason the VHTLC exists
for everything above it.

## Timing

### Symbols and policy

| | meaning | mainnet | regtest |
|---|---|---|---|
| E | arkd `unilateralExitDelay` — every CSV leaf ≥ E (arkd refuses otherwise) | 86016 s | 2048 s |
| T | `refundLocktime`, absolute CLTV (MTP) | | |
| d_c, d_s | unilateralClaim / unilateralRefundWithoutReceiver CSV, multiples of 512 s | | |
| K | blocks a broadcast may need to confirm, fee bumps included | 36 | 12 |
| N | ancestry depth the windows budget an unroll for | 20 | 20 |
| U | unroll time = 2 blocks per level × (N + 2) (TRUC: one unconfirmed level per block) | 44 blocks | 22 |
| D | blocks to notice misbehaviour and start responding | 1 | 1 |
| settle | blocks kept between settling a held HTLC and its expiry (LND cancels 18 out) | 24 | 24 |
| fast / slow | block interval when a block count must not run out early / must be covered | 540 / 660 s | 20 / 30 s |
| MTP lag | how far MTP (what CSV/CLTV check) trails wall time | 3600 s | 180 s |

`policyFor(E, network)` builds it; the block-time assumptions are the
network's, never the counterparty's word. **Units:** a time lock that must
outlast some blocks counts them as *slow* blocks; a block count that must
outlast a time span counts *fast* blocks; MTP lag is added on the side where a
lock opens late.

### The constraints

Each is a check one side makes before committing (`vhtlc.ts`); each attack is a
regtest drill (`test/regtest/vhtlc_*.test.ts`).

- **C0** d_c, d_s ≥ E.
- **C1** d_s ≥ d_c + slow(K): on chain, the preimage holder confirms first.
- **S1 — the user cheats on a send** by unrolling right after funding and
  settling the HTLC at its very expiry: arkswapd must still claim before the
  user's lone leaf. **d_s = slow(maxHtlcBlocks + K) + MTP lag**, maxHtlc =
  (window − payMargin) / blockTime (`sendTimeouts`).
- **S2** arkswapd never pays an HTLC that could outlive T (`cltvLimit` from T).
- **S3** arkswapd checks the VHTLC isn't being unrolled before paying (S1 holds anyway).
- **S4 — the operator (arkswapd + arkd) cheats on a send** by refusing the T
  refund: the user unrolls and takes it back after d_s — but the unroll must be
  on chain before the batch can be swept. Funding coins need **batch life ≥
  window + slow(U + K) + MTP lag** (`sendFundingMinLifeSecs`), and the bridge
  starts the unroll at **batch expiry − slow(D + U + K)** (`unrollDeadline`).
- **R1 — the operator cheats on a receive** by refusing the claim after seeing
  P, then taking the VHTLC with the T refund: the user's on-chain claim must
  confirm before T. **T − now ≥ d_c + slow(D + U + K)** at claim time; past
  `receiveClaimDeadline` (= T − that) with the claim not landed, the bridge
  goes on chain.
- **R2 — the operator funds from a coin about to expire:** the user checks
  **batch expiry − now ≥ slow(D + U + K)** before claiming; arkswapd funds only
  from coins outliving T by that (`receiveFundingMarginSecs`).
- **R3** a late offchain claim right before T still settles (the HTLC outlives T).
- **R4 — the user cheats on a receive** by unrolling at T and claiming on chain
  as late as d_s allows: the HTLC must still be alive to settle with the P that
  claim reveals. Hold-invoice final CLTV = **fast(window) + U + fast(d_s) + K +
  settle**; d_s is kept at its minimum, d_c + slow(K).
- **R5 — the VHTLC is unrolled before the user claims** (by anyone): the user
  claims on chain after d_c, arkswapd's leaf only after d_s (C1); R1's window
  covers it before T.

### What that comes to on mainnet

| | send (90 h window) | receive (6 h invoice) |
|---|---|---|
| T − funding | ≤ 90 h — measured per invoice (`queryRoutes` + 36 blocks, at least 1 h), the configured window is the cap | 6 h + 38.7 h = 44.7 h |
| d_c | 1.00 d | 1.00 d |
| d_s | 4.44 d | 1.27 d |
| funding coin needs | 4.40 d of batch life (4.65 d at the 96 h the bridge accepts) | T + 14.8 h ≈ 2.48 d |
| other | | hold-invoice final CLTV 607 blocks (measured paid over 1 hop) |

These couple to settings outside the protocol (operator workspace `SETTINGS.md`
§1): the bridge's auto-refresh window and arkd's expiry gap (4.75 d) sit above
the send funding life, and arkswapd renews a float coin at 1.25 × the receive
funding life (≈ 3.1 d, `floatRenewThresholdSecs`) — otherwise there are
stretches where no coin may fund a swap.

### Depth

N is a budget, **not a gate**: a coin deeper than 20 levels still funds (chains
grow two levels per offchain spend and only a refresh resets them, so a gate
failed sends between refreshes). For such a coin the on-chain fallbacks that
race a clock (R1, R2, R4, S4) are best-effort; the CSV races (S1, R5) start at
the VHTLC's own confirmation and are unaffected. The bridge's coin selection
takes the shallowest coins first. Raising N widens every window instead.

### One user paying another

When a send pays one of arkswapd's own receives (same BOLT11), Lightning can't
carry it: LND refuses a payment to itself, and the receive's hold-invoice final
CLTV (R4, 607 blocks) is longer than any HTLC a send may lock (S2, 539 at 90 h).
arkswapd settles it on the two swaps instead, the way CLN settles a payment to
itself (`packages/arkswapd/lnd/internal.ts`):

- **T from the receive, not a route.** `/send/init` sees the invoice is ours and
  sets **T = the receive's preimage horizon + payMargin** — the latest the
  receiver's P can surface (R4 in time: T_r + MTP lag + slow(D), and for a
  VHTLC receive + slow(U + K) + its d_s; `receivePreimageHorizon`), with the
  margin S2 keeps before T. The send's d_s follows from that window as for any
  send (`sendTimeouts`), so S1 holds with "the HTLC's expiry" read as "the
  preimage horizon".
- **Funded → the receive is the send's.** arkswapd claims the receive for that
  send (once, while it is unpaid and the real invoice still OPEN — an outside
  HTLC that got there first keeps the invoice), cancels the real hold invoice,
  and funds the receive from its float as if an HTLC had arrived. The real
  invoice is never settled.
- **The receiver's claim pays the send.** The receiver claims as for any
  receive; arkswapd claims the send with that P. Whatever asks "LND" about the
  payment (cancel gate, resolve, scanner, on-chain executor) gets the answer
  read off the two rows: in flight while the receive is unpaid or funded,
  succeeded once it settled, failed once it can't (never funded, or refunded to
  arkswapd). So the payer's cooperative cancel opens only once arkswapd has its
  funding of the receive back — and the payer's T refund opens after the
  horizon, past arkswapd's own T_r refund.
- Neither user does anything different, and the fee is the ordinary send fee.

On mainnet, for a receive issued just now (T is fixed by the receive, so the
window shrinks as the receive ages):

| | VHTLC receive | 4-leaf receive (below dust) |
|---|---|---|
| T − funding | 91.34 h | 7.35 h |
| send d_s | 4.50 d | |
| funding coin needs | 4.46 d of batch life | |

The window grows with arkswapd's `receiveWindowSecs`: it stays under the 96 h
the bridge accepts only while that is ≤ 38384 s (~10.66 h), and its funding
life (4.46 d at 6 h) is now the longest the bridge's auto-refresh window must
stay above (operator workspace `SETTINGS.md` §1).

## Recovery, in order

| situation | path | time |
|---|---|---|
| LN failed, both up | cooperative cancel (`cancel` leaf) | seconds |
| arkswapd gone after T | T refund (`refund` leaf, sender + arkd) | at T |
| arkd refuses too (S4), or the output was unrolled | the sender's lone leaf after an unroll | d_s + chain |
| a receive's claim refused (R1) / VHTLC unrolled (R5) | the receiver's preimage leaf after an unroll | d_c + chain, before T |

## On-chain enforcement

The leaves only matter if someone acts on them; both ends do, automatically,
for the swap's own output:

- **arkswapd** (`onchain.ts`, needs a chain backend — bitcoind or an esplora
  that names spenders): notices an unroll (the VHTLC's txid on chain, or arkd's
  flag), pushes the rest with CPFPs from its fuel (a P2TR of its key), then:
  on a paid send, claims with the preimage after d_c; on a receive, settles the
  HTLC the moment the user's on-chain claim shows P, or takes the VHTLC back
  after d_s and only then cancels the HTLC. It rebroadcasts what sits, and
  sweeps its own coins an unroll dragged on chain (its change in the funding
  tx) to the fuel after the exit delay.
- **The bridge** (its exit engine): a receive VHTLC is vaulted before P leaves;
  R1 and R5 hand it to the engine, which claims through the preimage leaf; S4
  hands a send to it at `unrollDeadline`. Swap vtxos are swept as soon as their
  CSV allows, a failed exit is restarted every two minutes.

## Trust and limits

- Each side verifies the other's offer from the script and the numbers alone —
  nothing assumes the counterparty runs this code.
- **Liveness:** the honest side must be online inside its window (R1: the 38.7 h
  before T; S4: T to the unroll deadline; arkswapd: between d_c and d_s).
- **Fuel:** an empty fuel address can't push an unroll before its deadline.
- **Below dust** the funder is trusted up to `a` (see the 4-leaf section).
- **Another arkswapd's invoice of dust or more can't be paid:** its 607-block
  final CLTV doesn't fit under a send's 539 (R4 vs S2). Only one arkswapd's own
  users pay each other (above); below dust the receive invoice is short enough.
- A send whose VHTLC the server unrolls without paying waits for S4's deadline
  on the bridge side (no loss — preimage-less, nobody else can take it — but
  locked up to a batch life).
- The live list of these, with their status, is the operator workspace's
  security ledger (`SUBDUST_ATOMIC_SECURITY_REVIEW.md`, F32–F42).

## Code

| | |
|---|---|
| `src/vhtlc.ts` | policy, timeouts, both sides' checks, deadlines, `buildVhtlc` |
| `src/script.ts`, `src/swap_script.ts` | the 4-leaf script, role leaves over either script |
| `src/tx.ts`, `src/split.ts`, `src/params.ts` | funding, claim/cancel/refund builders, presigns, the claim split |
| `src/eligibility.ts`, `src/coin_select.ts`, `src/fees.ts` | which coins may fund, whole-input selection, the send fee |
| `src/onchain_leaf.ts` | spending a leaf on chain (preimage witness laid out by hand) |
| `src/chain/` | the bitcoind backend and spender lookup (esplora is the SDK's) |
