# syntax=docker/dockerfile:1
# Build context = the bridge repo root (a bun workspace): arkswapd and the
# protocol it shares with the bridge (packages/arkswap-core) are both packages
# there; the bridge's own src/ is not needed in this image.

FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/arkswap-core/package.json packages/arkswap-core/
COPY packages/arkswapd/package.json packages/arkswapd/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-alpine AS runtime
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock ./
COPY packages ./packages
# The operator CLI talks to the admin API on this container's 127.0.0.1:
#   docker exec -it arkswapd arkswap-cli help
RUN printf '#!/bin/sh\nexec bun run /app/packages/arkswapd/cli.ts "$@"\n' > /usr/local/bin/arkswap-cli && chmod +x /usr/local/bin/arkswap-cli
EXPOSE 9010
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "run", "packages/arkswapd/healthcheck.ts", "/config/arkswapd.json"]
CMD ["bun", "run", "packages/arkswapd/main.ts", "/config/arkswapd.json"]
