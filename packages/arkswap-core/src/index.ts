// arkswap-core — the atomic Ark⇄Lightning swap protocol, shared by the swap
// provider (packages/arkswapd) and its client (the bridge, src/atomic): the
// 4-leaf shared vtxo (sub-dust) and the VHTLC (dust and above), their tx
// builders and presigns, the timing policy both sides check each other
// against, funding-coin selection, and the chain backends the on-chain paths
// run on. One copy in one repo, so client and server cannot drift — a protocol
// change lands on both sides in the same commit.
export * from './script'
export * from './params'
export * from './split'
export * from './eligibility'
export * from './tx'
export * from './state'
export * from './fees'
export * from './vhtlc'
export * from './swap_script'
export * from './onchain_leaf'
export * from './ark_util'
export * from './coin_select'
export * from './chain/bitcoind'
export * from './chain/spender'
