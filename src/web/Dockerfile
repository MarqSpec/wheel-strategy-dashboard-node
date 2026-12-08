# syntax=docker/dockerfile:1
#
# Options Wheel Dashboard — web frontend image, built from the repository root because it is a member of the pnpm
# workspace. Tracked by SemVer tags only (DEPLOYMENT.md, *Promotion flow*).
#   docker build -t web:dev -f src/web/Dockerfile .

FROM node:24-alpine AS build
# Corepack runs the pnpm version pinned in package.json's packageManager.
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY src/options-wheel-dashboard-api/package.json src/options-wheel-dashboard-api/
COPY src/web/package.json src/web/
RUN pnpm install --frozen-lockfile --filter web...
COPY src/web/ src/web/
# The Scanner's filter schema, which src/api/scanner.test.ts reads to hold the tab's copy to the API's (FR-6). `tsc -b`
# type-checks the tests with the rest of src, so the build needs the file as well as the test target.
COPY src/options-wheel-dashboard-api/src/scanner/scan-filter.v1.schema.json src/options-wheel-dashboard-api/src/scanner/
# The API's base URL (D-16), public: Vite inlines it into the bundle. Empty means the page's own origin. Never a key:
# the user types the key into the page.
ARG VITE_API_BASE_URL=
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
RUN pnpm --filter web run build

# Lint and any tests: `docker build --target test -f src/web/Dockerfile .`
FROM build AS test
RUN pnpm --filter web run lint && if grep -q '"test":' src/web/package.json; then pnpm --filter web run test; fi

FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="web" \
      org.opencontainers.image.source="https://github.com/MarqSpec/wheel-strategy-dashboard-node" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
COPY src/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/src/web/dist /usr/share/nginx/html
# The unprivileged nginx image runs as a non-root user and listens on 8080.
EXPOSE 8080
