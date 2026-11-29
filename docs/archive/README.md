# docs/archive

Finished plans and point-in-time audits — how a feature got to where it is.
They are kept for the reasoning behind it, not as a description of the
current code: section numbers cited from code comments still resolve here,
but names and paths inside them are as they were (e.g. `subdustd`, Boltz,
`src/atomic/` before the protocol moved to `packages/arkswap-core/`), and
relative links point at the repo root they were written in.

| file | what it was | the current description |
|---|---|---|
| `ATOMIC_SUBDUST_PLAN.md` | the atomic sub-dust swap epic (2026-07–09): the 4-leaf shared vtxo, its spikes, decisions, the Boltz fork, cooperative cancel, per-invoice T | `packages/arkswap-core/PROTOCOL.md` |
| `EXIT_PLAN.md` | the unilateral-exit epic (2026-07): tickets #01–#17, spikes, the regtest drill | `EXIT_DESIGN.md`, `regtest-e2e/RUNBOOK.md` |
| `SECURITY_AUDIT.md` | the 2026-08-02 whole-app audit (CSRF, NWC, exit, the Boltz rails); all items fixed or accepted | the operator workspace's security ledger |

The operator workspace keeps its own archive (`archive/`): the Boltz →
arkswapd migration plan and the F32 (VHTLC) plan.
