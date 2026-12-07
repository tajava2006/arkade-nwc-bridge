// The desktop host (APP_DESIGN.md §4): Bun, a sqlite file, data/config.json,
// Bun.serve on loopback, and process signals. Everything else is the core.
import './polyfills'

import { createBridge } from './core'
import { loadConfig, readOverridesFile } from './host/bun_config'
import { openBunDb, openBunImage } from './host/bun_db'
import { serveWeb } from './host/bun_web'
import { PingableWebSocket } from './nostr/ping_ws'

async function main(): Promise<void> {
  const cfg = loadConfig()

  console.log('arkade-nwc-bridge starting')
  console.log(`  network        ${cfg.network}`)
  console.log(`  http           http://${cfg.httpBind}:${cfg.httpPort}`)
  console.log(`  sqlite         ${cfg.dbPath}`)

  const bridge = await createBridge({
    config: cfg,
    readOverrides: () => readOverridesFile().overrides,
    openDb: () => openBunDb(cfg.dbPath),
    openImage: openBunImage,
    WebSocket: PingableWebSocket,
  })

  const web = serveWeb(cfg, bridge.fetch)
  console.log(`  web ui         ${web.url}`)

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n${signal} received, shutting down`)
    await web.stop()
    await bridge.stop()
    process.exit(0)
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      shutdown(signal).catch((err) => {
        console.error('shutdown error:', err)
        process.exit(1)
      })
    })
  }
}

main().catch((err) => {
  console.error('fatal:', err)
  process.exit(1)
})
