import type { Config } from '../config'
import { readServerOverrides } from './bun_config'
import { createWebApp, type WebServerDeps } from '../web/server'

export interface WebServer {
  stop(): Promise<void>
  url: string
}

/** The desktop's ingress: Bun's HTTP server in front of the core's fetch. */
export function serveWeb(cfg: Pick<Config, 'httpBind' | 'httpPort'>, fetch: (req: Request) => Response | Promise<Response>): WebServer {
  const server = Bun.serve({
    port: cfg.httpPort,
    hostname: cfg.httpBind,
    // Bun's default (10s) also cuts off responses still waiting on upstream
    // reads — routes that touch esplora (feeRate/funding/step probes) need
    // the headroom on a slow day
    idleTimeout: 30,
    fetch,
  })
  // Read server.port instead of cfg.httpPort — they differ when cfg.httpPort
  // is 0 (tests bind to an OS-picked port).
  return {
    stop: async () => {
      server.stop()
    },
    url: `http://${cfg.httpBind}:${server.port}`,
  }
}

/**
 * The web app alone behind Bun, for tests that drive the UI over HTTP. The
 * server pins default to the desktop's data/config.json, as the web server
 * read them before the core split.
 */
export function startWebServer(
  deps: Omit<WebServerDeps, 'serverOverrides'> & Partial<Pick<WebServerDeps, 'serverOverrides'>>,
): WebServer {
  return serveWeb(deps.cfg, createWebApp({ serverOverrides: readServerOverrides, ...deps }).fetch)
}
