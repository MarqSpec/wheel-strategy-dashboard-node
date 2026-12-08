# syntax=docker/dockerfile:1
#
# Options Wheel Dashboard — options-wheel-dashboard-api image. Tracked by SemVer tags only: :X.Y.Z, plus the moving :staging and :production
# (DEPLOYMENT.md, *Promotion flow*). VERSION is passed by the workflows.
#   docker build -t api:dev -f Dockerfile .
#   docker build --target test -f Dockerfile .

FROM node:24-alpine AS build
# Corepack runs the pnpm version pinned in package.json's packageManager.
RUN corepack enable
WORKDIR /repo

# Install from the manifests and the lock first, so the layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY src/options-wheel-dashboard-api/package.json src/options-wheel-dashboard-api/
COPY src/web/package.json src/web/
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.base.json vitest.config.ts ./
COPY src/ src/
RUN pnpm exec tsc -b src/options-wheel-dashboard-api/tsconfig.build.json

# Unit tier (CONVENTIONS.md §8.1): `docker build --target test .`
FROM build AS test
RUN pnpm test

# A production-only copy of the package and its dependencies.
FROM build AS deploy
RUN pnpm deploy --filter options-wheel-dashboard-api --prod --legacy /out

FROM node:24-alpine AS runtime
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="options-wheel-dashboard-api" \
      org.opencontainers.image.source="https://github.com/MarqSpec/wheel-strategy-dashboard-node" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=deploy /out ./
# The base image's non-root user.
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
