// The SDK's ESM warming + EventSource shim live in arkswap-core (every process
// that runs the Ark SDK needs them — the bridge and arkswapd alike). Every
// bridge entrypoint imports this file first.
import 'arkswap-core/polyfills'
