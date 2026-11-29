# syntax=docker/dockerfile:1
# A bun workspace: the bridge (src/) imports the swap protocol as the
# workspace package arkswap-core (packages/arkswap-core), so its manifest goes
# in before the install (bun.lock lists every workspace) and its source into
# the runtime image. packages/arkswapd is a separate image (its own Dockerfile).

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
COPY packages/arkswap-core ./packages/arkswap-core
COPY src ./src
EXPOSE 4282
CMD ["bun", "run", "src/index.ts"]
