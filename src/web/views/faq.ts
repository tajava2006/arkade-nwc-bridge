import { html, type RawHtml } from '../../lib/html'
import { layout } from './layout'
import { RENEW_WINDOW_LABEL } from './send'

// Plain-language answers to the questions a user should ask before trusting
// an Ark wallet with money. The rule of the page: where a guarantee has a
// sharp edge, the edge is stated — a self-custody claim that rounds up is
// worth less than no claim at all. Deep dives live in the design docs
// (EXIT_DESIGN.md, docs/archive/ATOMIC_SUBDUST_PLAN.md); this page is the honest summary.

export function faqView(): RawHtml {
  return layout({
    title: 'FAQ',
    current: 'faq',
    body: html`
      <h2>Is this wallet self-custodial?</h2>
      <p>
        <strong>Yes — as long as the wallet uses Ark the way Ark has to be used, and
        that part is mostly this wallet's job, not yours.</strong> A self-custodial
        layer 2 has to pass four tests: a deposit becomes L2 money atomically; a
        withdrawal becomes an onchain coin atomically; you can withdraw on your own,
        without the server and even against it; and nobody else can touch your L2
        money. Ark passes the first three by design. The fourth has one exception —
        money you have only just received — and that edge, like Ark's others, is
        handled entirely on your side, by the client, with nothing asked of the
        server. What decides ownership isn't whether the logic is simple but whether
        it depends on anyone else: a little complexity that runs only on your own
        device just takes care to build.
      </p>
      <p>
        <strong>Can I always escape to onchain L1 without anyone's help?</strong> Yes.
        Ark guarantees this at the protocol level — every VTXO carries a pre-signed
        unilateral exit chain that needs nobody's cooperation to broadcast — and this
        app makes the guarantee usable: while it runs, the <a href="/exit">Exit tab</a>
        keeps those proofs mirrored locally on its own, so the escape hatch works even
        with the server dead. This isn't a chore you have to tend — leave the bridge
        running and the <em>Exit readiness</em> tile on the dashboard just tells you the
        proofs are backed up. The one judgment call that is genuinely yours: if the
        server has truly vanished, exit <em>before</em> your VTXOs' expiry — past that
        the proofs are dead paper. But a server that briefly blipped offline is not a
        server that fled. If it's just down, wait for it to come back and move your
        money out with an ordinary onchain send from the <a href="/send">Send tab</a> —
        that is always far cheaper than a unilateral exit. Press the exit button only
        once you are convinced the server is gone for good. What keeps that escape
        worth taking — its cost — is the exit-cost question below.
      </p>
      <p>
        <strong>Am I the only one who can spend it?</strong> For money that came from
        someone else, not until its next refresh — treat it like an unconfirmed
        onchain payment. A VTXO you <em>received</em> offchain could in theory be
        double-spent if the Ark server colluded with a <em>previous owner</em>, and
        "previous owner" means everyone who held it since it was last anchored onchain
        by a refresh, not just the person who paid you. A refresh cuts that chain: it
        re-issues the coin to you alone, committed onchain — from then on it is
        cryptographically yours.
      </p>
      <p>
        And it stays yours. Spending a refreshed coin and taking the change back
        <em>looks</em> like it could still be double-spent, but every previous owner of
        that change is you, so there is no one left to collude with. Only money from
        someone else starts a new unconfirmed stretch. So the whole mental model is the
        one you already use onchain: a payment from someone else is zero-conf until it
        settles — fine to accept for everyday amounts; for a large one, count it as
        received once the refresh lands. If your style is to receive a large amount now
        and then and spend it down in small payments, nearly everything you hold is
        entirely yours. Sub-dust amounts have their own caveat — see the sub-dust
        question below.
      </p>

      <h2>How long until money I received is fully mine?</h2>
      <p>
        Until your next refresh — and today that can take a while. Servers ration early
        refreshes: the default server accepts one only once a coin is within
        ${RENEW_WINDOW_LABEL} of its expiry (the same window this bridge's automatic
        refresh uses) and answers "not yet" before that. A coin you receive keeps the
        expiry of the coin that paid you, so its unconfirmed stretch can last anywhere
        from hours to weeks.
      </p>
      <p>
        Why the wait: a refresh is free to you and the server pays each round's onchain
        fee, so a server that took every early refresh could be made to burn fees on
        rounds forever. Gating them by expiry is the simple defense — a policy choice,
        not a technical limit. Paradoxically, that makes the wait longest now, while Ark
        is young. A round's onchain cost doesn't grow with the number of people
        refreshing in it, so as more users bring in more fees, a server can afford to run
        rounds far more often and let anyone who wants ride along in a round that is
        happening anyway. It could also offer an early refresh for a small fee to someone
        who just received a large sum with plenty of expiry left — and once that round is
        running, everyone else who wants to can join it at no extra cost. Either way, the
        stretch between receiving money and owning it outright shrinks as Ark grows.
      </p>

      <h2>What is a refresh?</h2>
      <p>
        An onchain settlement round that wipes a VTXO's history clean. It cuts the chain
        of previous owners described above and re-issues a brand-new VTXO bound to you
        and you alone, committed onchain. At the same time it resets the expiry clock
        and the exit cost (see below). The server pays the round's onchain fee; it costs
        you nothing. You rarely trigger it by hand: while the bridge is running, the
        moment any VTXO comes within ${RENEW_WINDOW_LABEL} of expiry, <em>all</em> of
        them are refreshed together, then split into a few small everyday coins and one
        large one (the exit-cost question says why). The manual button and the details
        are on the <a href="/send">Send tab</a>.
      </p>

      <h2>If full ownership needs an onchain refresh, why use Ark at all?</h2>
      <p>
        Because a refresh isn't an onchain transaction of your own. A settlement round is
        one shared transaction: many people refresh in it together, and the coins being
        refreshed add nothing to its size — the per-user tree lives offchain, and only a
        small commitment lands on L1. Its block space stays constant however many people
        refresh in it, which is different in kind from an exchange's batched withdrawal,
        where every recipient still needs an output of their own. Lightning, by contrast,
        spends block space one pair at a time to open and close each channel. People
        entering from or leaving to the chain do add an input or an output each — block
        space taken for them alone, so theirs to pay for (a withdrawal here already
        carries its own fee) — while those who stay on L2 burden no one. Fees follow how
        exclusively you take block space, so every one of these benefits comes from living
        on L2.
      </p>
      <p>
        So Ark scales Bitcoin, but in a different direction from Lightning. In internet
        terms, Lightning improves latency and Ark improves throughput. Ark doesn't make a
        large amount final in an instant, but large amounts rarely need that; what they
        need is to settle without each one claiming block space for itself. Everyday
        payments, where speed matters, settle offchain at once — and Lightning, both
        ways, runs atomically through the operator's swap service, with no node for you
        to run. Taken to its end, the first bitcoin someone ever receives could be a VTXO
        and they might never touch the chain at all: even moving to another Ark server is
        an atomic Lightning payment to a wallet there, not an onchain step. That is how
        Ark scales.
      </p>

      <h2>Doesn't a unilateral exit get too expensive to be worth anything?</h2>
      <p>
        It can — this is the biggest thing an Ark wallet has to get right. Exiting a VTXO
        means replaying onchain, in order, every offchain transaction since its last
        refresh, and whoever exits pays all of their fees. Each offchain spend adds one
        more transaction to replay, so a busy coin's exit cost climbs by a few hundred
        sats per payment until it passes the coin's value; from then on your ownership
        of that coin is ownership in name only. It is contagious, too: pay with a worn
        coin and a clean one together and the change inherits both histories, and
        nothing short of a refresh resets it. A wallet left to the defaults drifts to the
        worst case — a refresh merges everything into one coin, and the SDK's selector
        reaches for the largest coin first.
      </p>
      <p>
        This wallet does the opposite. After each refresh it carves off three small
        everyday coins of 5,000 sats and keeps the rest as one large coin. It pays from a
        single coin whenever one covers the amount, and always the most worn-out first:
        the coin with the least left after its exit cost, the one with the least still to lose.
        The wear piles up in those pockets — if the server ever vanished, they are what
        you would write off — while the large coin stays a short replay away from the
        chain. The <a href="/exit">Exit tab</a> shows each coin's measured exit cost. A
        cheap exit is also what makes the promise hold: if you can always walk away
        cheaply, a server that refuses to cooperate only ruins itself.
      </p>

      <h2>What are the fees?</h2>
      <p>
        Money coming <strong>in</strong> is free: a Lightning receive carries no swap
        fee (the invoiced amount lands in full; the sender pays their own routing),
        and an onchain deposit has nothing deducted on conversion (you only pay the
        mining fee of your own deposit transaction). Moving <strong>within</strong>
        Ark is free — offchain sends and refreshes cost nothing. Money going
        <strong>out</strong> is charged: onchain withdrawals pay a flat withdraw fee,
        Lightning sends pay a small fixed share of the amount (the operator pays
        the routing out of it). The live numbers are always shown before you
        confirm on the <a href="/send">Send tab</a>.
      </p>

      <h2>Are deposits and withdrawals atomic?</h2>
      <p>
        Lightning, both directions and any amount, runs on the operator's own swap
        service, and it is atomic: each payment uses a shared vtxo with pre-signed
        spends. The preimage that pays one side is the one that settles the other;
        a failed payment is unwound at once, and a timeout refund covers the rest.
        Nobody can end up holding both sides. Onchain deposits are protected by a timelock of their own: if a
        deposit is never converted into a VTXO, you reclaim it unilaterally onchain
        once the timelock expires. Onchain withdrawals happen inside a settlement
        round — you give up the VTXO only in the same transaction that creates your
        onchain output.
      </p>

      <h2>What is "sub-dust"?</h2>
      <p>
        Amounts below 330 sats — the dust floor for this output type. They can't be
        standalone onchain outputs, so on Ark they exist as <em>recoverable</em>
        VTXOs: really yours, but not spendable on their own until a refresh, with
        ASP-cooperative rather than unilateral enforcement. They fold back into your
        spendable balance at the next refresh (automatic) or ride out with an
        onchain withdrawal — never lost, just parked. The upside of supporting them
        at all: 1-sat zaps work here, which is what the atomic-swap question below
        exists to make honest.
      </p>

      <h2>Arkade can't swap under 330 sats. This one can — is it really atomic?</h2>
      <p>
        <strong>Why Arkade can't:</strong> A sub-dust output <em>can</em> still exist on
        Ark — that's the recoverable VTXO from the question above — you just can't use it
        until a refresh folds it in. A plain sub-dust send is therefore fine: it drops
        that recoverable VTXO straight onto the recipient's address, done. A <em>swap</em>
        is where it breaks. The standard construction routes the amount through an
        intermediate HTLC script address that the counterparty has to claim to complete
        the atomic exchange — but while that HTLC output is sub-dust, nobody can use it
        until a refresh, so the atomic step never closes. That's why Arkade's own swap
        path sets a ~330-sat minimum.
      </p>
      <p>
        <strong>How this one does:</strong> the amount never has to stand alone as a
        dust output that someone sweeps by itself. The swap funds one shared VTXO of
        normal size — comfortably above dust — and the funder pre-signs the claim as a
        split of it: <code>{ funder: V − a, claimer: a }</code>. Revealing the Lightning
        preimage is what lets the claimer execute that pre-signed split. So the amount
        <em>a</em> does end up as an output — but as an ordinary sub-dust recoverable
        VTXO handed over by the funder's pre-signature, not as an independent HTLC output
        that has to clear the dust floor to be swept. The only thing that must stay above
        dust is the shared funding output (and the refund path), and it is — that's what
        carries the real onchain exit. A 1-sat payment rides inside a normal-sized
        commitment.
      </p>
      <p>
        <strong>Is it atomic?</strong> Yes, in the exact swap sense: the funder
        cannot lose the funding without the preimage being revealed (full refund
        after the timeout, unilateral exit underneath), and the claimer can only get
        paid by revealing the preimage — the same act that settles the Lightning
        side. Verified live on mainnet in both directions. One honest caveat, on the
        success path specifically: when the Lightning side settles and the claimer takes
        their share, that share is a sub-dust <em>recoverable</em> VTXO — so, like any
        sub-dust, it can't be used until the next refresh folds it in. Put plainly: the
        VTXO piece is exchanged <em>atomically</em>, but the piece you walk away holding
        has no unilateral-exit right of its own. (That's the success path only. If
        Lightning fails and the swap refunds, the funder gets their original
        dust-or-larger VTXO back intact — no sub-dust in the picture.) The limitation is
        bounded by the amount itself (&lt; 330 sats) and is inherent to sub-dust on any
        Ark, not to this swap.
      </p>

      <h2>But some Ark wallets do sub-dust swaps already — how?</h2>
      <p>
        Those aren't running arkd's design — that's <strong>bark</strong>, the
        implementation from the Second team, and the difference is a deliberate policy
        trade-off, not magic. Bark <em>never</em> merges VTXOs. Because inputs are never
        combined, a sub-dust VTXO's un-exitability can never leak into the exit rights
        of the VTXOs around it — each stays linearly isolated. So a sub-dust piece is
        free to move around on the premise that it simply has no unilateral-exit right,
        and that is what lets bark hand a sub-dust amount across a swap at all.
      </p>
      <p>
        One honest correction, because it's exactly this wallet's differentiator: bark's
        sub-dust swaps are <strong>not atomic</strong>. They're server-trusted — there's
        no pre-signed commitment underneath, so if a swap half-completes the server can
        end up sweeping the sub-dust HTLC. Receiving the piece works, and unilaterally
        exiting the piece you received is blocked — but that exit limitation is true
        here too; it's inherent to sub-dust on any Ark.
      </p>
      <p>
        Bark's real cost is fragmentation. Because VTXOs only ever split and never
        merge, they multiply — and the sharp part is that <em>when you receive money you
        don't control how many sub-dust pieces it arrives as</em>. You think you got
        30,000 sats; it could be a hundred 300-sat pieces, each with no unilateral-exit
        right — funds that depend entirely on the ASP. Arkade's design forbids spending
        sub-dust before a refresh, which is more restrictive, but it also means those
        fragmented, non-exitable crumbs can never land on you in the first place: an
        ordinary receive is always a single, fully-exitable chunk.
      </p>
      <p>
        So each design pays for its own strength. Bark buys relatively free sub-dust
        swaps at the risk that a receiver ends up holding fragmented, largely
        non-exitable money. Arkade keeps the upside — clean, single-chunk,
        fully-exitable receives — and its one real downside, no sub-dust swaps, is
        exactly the gap this wallet closes, <em>atomically</em>. So on this side you keep
        the Arkade design's strengths, with that weakness solved by this app.
      </p>

      <h2>I used the same key in another wallet — do the exit proofs stay correct?</h2>
      <p>
        First, what "another wallet" has to mean: the same key doesn't make two wallets
        compatible on its own — they also have to be on the <em>same Ark server</em>,
        because a VTXO only exists on the server that issued it. Which server this bridge
        talks to is the choice you made at fresh start: pick Official Arkade and you
        share a wallet with <code>arkade.money</code>; pick this bridge's operator (the
        default) and you share one with
        <code>https://wallet.hoppe-relay.it.com/</code>. With that settled — same key,
        same server — anything you receive in the other wallet, <em>including the change
        left over from its own sends</em>, shows up here and gets its exit proofs
        mirrored just the same.
      </p>
      <p>
        Yes. The bridge continuously mirrors every VTXO's pre-signed exit proofs
        while the server is reachable, and it never takes the server's word for a
        deletion. A VTXO that disappears from the server's list is removed from the
        local vault only with evidence: a spend actually signed by <em>your</em> key
        (a spend made from another wallet holding the same key verifies identically —
        no false alarms), an expiry passed by the local clock, or a completed exit of
        our own. Anything else is <strong>quarantined</strong> — proofs kept, still
        exitable until expiry, flagged loudly on the dashboard and the
        <a href="/exit">Exit tab</a>. The reverse direction is watched too: if the
        server credits you a VTXO but withholds its proofs, the <em>Exit
        readiness</em> tile shows proven &lt; claimed as a red warning.
      </p>

      <h2>What do I need to back up?</h2>
      <p>
        One secret: the nsec. It is both the wallet key (all VTXOs, the boarding
        address, the exit fuel) and the Nostr identity (NWC connections, the noffer).
        The <a href="/backup#keys">Backup tab</a> shows it when you confirm, and on a
        desktop <code>bun run show-nsec</code> prints it. As long as the Ark server is
        cooperative you don't need to separately back up the exit proofs — the bridge
        re-mirrors them from the server on any fresh start, out of that one secret.
      </p>
      <p>
        The <a href="/backup">Backup tab</a> downloads the whole database instead —
        the key with everything else (connections, swap state, history, the exit
        vault). That's the copy to move a wallet with, and on the phone app it's the
        way the key leaves at all. Anyone holding the file holds the wallet.
      </p>
      <p>
        <em>Show as a Bitcoin key</em> on the Backup tab (or
        <code>bun run show-btc-key</code> on a desktop) gives the <em>same</em> key as
        WIF + descriptor. It isn't a second thing to back up — it's the same secret in
        different clothing, there for one specific job: importing into any onchain
        descriptor wallet to directly reclaim the <strong>exit-fuel</strong> coins (the
        onchain sats that pay for CPFP/sweep during an exit) without this bridge. If you
        do that, note the imported wallet won't see those UTXOs until <em>you</em> run a
        rescan yourself.
      </p>

      <h2>What if the Ark server goes down — or disappears for good?</h2>
      <p>
        The bridge still boots (degraded mode) from its local vault and public
        esplora alone, and the <a href="/exit">Exit tab</a> works fully: unroll the
        pre-signed chains, wait out the timelock, sweep to an address you control.
        The clock that matters is each VTXO's expiry — exit before it. That is why
        <em>Exit readiness</em> lives on the dashboard rather than buried in a menu.
      </p>

      <h2>Do I need to keep the bridge running?</h2>
      <p>
        It comes down to how much you trust the server. Keep it running if you think the
        server might try to cheat you — a live bridge keeps proofs mirrored and runs
        refreshes automatically, so nothing quietly expires out from under you. Keep it
        running too if you use NWC, since those connections need it reachable.
      </p>
      <p>
        If you don't use NWC and don't think the server will cheat, it's fine to leave
        it off. Even past a VTXO's expiry a cooperative server will still refresh you
        into a clean VTXO — your money doesn't vanish the instant the clock ticks over.
        The catch is that this is a courtesy, not a cryptographic guarantee: once expiry
        passes, the trustless unilateral-exit proofs are dead paper and recovery is up
        to the server's goodwill. So the safe habit is to turn the bridge on once as
        each expiry window approaches — while it runs it refreshes you trustlessly,
        before the clock ever runs out. Expiry windows are measured in weeks (each
        VTXO's countdown is on the <a href="/send">Send tab</a>).
      </p>
    `,
  })
}
