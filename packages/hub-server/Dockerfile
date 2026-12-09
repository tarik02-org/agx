# agx hub: the server, serving the built web app, in one image. Needs PostgreSQL; see docs/hub/deploying.md.
# Build it from the repository's root, the whole pnpm workspace being its context:
#   docker build -f packages/hub-server/Dockerfile .   (or podman build)

ARG NODE_IMAGE=docker.io/library/node:26-slim
ARG PNPM_VERSION=12.16.1

# The manifests alone, so the dependency layers survive source changes.
# pnpm checks the lockfile against every workspace package's manifest, the ones the image does not install included.
FROM scratch AS manifests

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml /app/
COPY packages/client/package.json /app/packages/client/
COPY packages/hub-domain/package.json /app/packages/hub-domain/
COPY packages/hub-mcp/package.json /app/packages/hub-mcp/
COPY packages/hub-server/package.json /app/packages/hub-server/
COPY packages/hub-web/package.json /app/packages/hub-web/
COPY packages/opencode/package.json /app/packages/opencode/
COPY packages/release/package.json /app/packages/release/

# The web app is the same files on every platform: a multi-platform build makes it once, natively, not emulated.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
ARG PNPM_VERSION

# Node 25 and later ship without Corepack.
RUN npm install --global pnpm@${PNPM_VERSION} && npm cache clean --force

WORKDIR /app
COPY --from=manifests /app ./
RUN pnpm install --frozen-lockfile --filter "@agx-hub/web..." --filter agx-workspace

COPY tsconfig.hub.json vite.config.ts ./
COPY packages/hub-domain packages/hub-domain
COPY packages/hub-web packages/hub-web
RUN pnpm --filter @agx-hub/web build

FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION

RUN npm install --global pnpm@${PNPM_VERSION} && npm cache clean --force

WORKDIR /app
COPY --from=manifests /app ./
# The server and the workspace packages it imports, without development dependencies.
RUN pnpm install --frozen-lockfile --prod --filter "@agx-hub/server..."

FROM ${NODE_IMAGE}

# `git` imports skill sources.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/packages/hub-domain/node_modules packages/hub-domain/node_modules
COPY --from=deps /app/packages/hub-mcp/node_modules packages/hub-mcp/node_modules
COPY --from=deps /app/packages/hub-server/node_modules packages/hub-server/node_modules

COPY package.json ./
COPY packages/hub-domain/package.json packages/hub-domain/
COPY packages/hub-domain/src packages/hub-domain/src
COPY packages/hub-mcp/package.json packages/hub-mcp/
COPY packages/hub-mcp/src packages/hub-mcp/src
COPY packages/hub-server/package.json packages/hub-server/
COPY packages/hub-server/src packages/hub-server/src
# `scripts/demo-mcp-server.ts`, for demos (compose.yaml's `demo-mcp` service).
COPY packages/hub-server/scripts packages/hub-server/scripts
COPY --from=web /app/packages/hub-web/dist/client web

ARG AGX_HUB_VERSION=dev
ENV NODE_ENV=production \
    AGX_HUB_VERSION=${AGX_HUB_VERSION} \
    AGX_HUB_HOST=0.0.0.0 \
    AGX_HUB_PORT=4380 \
    AGX_HUB_WEB_DIR=/app/web

USER node
WORKDIR /app/packages/hub-server
EXPOSE 4380
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.AGX_HUB_PORT ?? 4380) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/main.ts"]
