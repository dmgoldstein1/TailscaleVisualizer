# syntax=docker/dockerfile:1
# Google Distroless Node.js 24 runtime (gcr.io/distroless/nodejs24-debian13:nonroot).
# Zero CVEs, non-root uid 65532 (`nonroot`), no shell / package manager, and no
# registry login required. Builder stages use `node:24-trixie-slim` to match
# the Debian 13 (Trixie) glibc ABI of the Distroless runner.
#
# In the Distroless Node image:
# - the base ENTRYPOINT is `["/nodejs/bin/node"]` and `/nodejs/bin` is not in $PATH,
# - CMD passes `["dist/index.js"]`,
# - HEALTHCHECK invokes `/nodejs/bin/node` directly via exec-form.

# Install production dependencies only
FROM node:24-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Build the application
FROM node:24-trixie-slim AS builder
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# Production image — Google Distroless Node.js 24 runtime, non-root (65532), no shell
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=65532:65532 /app/dist ./dist
COPY --from=deps --chown=65532:65532 /app/node_modules ./node_modules
COPY --from=builder --chown=65532:65532 /app/package.json ./package.json
# Manual-import fallback for POST /api/network/refresh when no API key is set
COPY --from=builder --chown=65532:65532 /app/tailscale-devices.json ./tailscale-devices.json

USER 65532:65532
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://localhost:5000/api/network/stats').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

CMD ["dist/index.js"]
