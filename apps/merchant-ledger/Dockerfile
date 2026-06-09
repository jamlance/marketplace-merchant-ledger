# Multi-stage build for Merchant Ledger.
FROM node:20-alpine AS builder
WORKDIR /work
RUN apk add --no-cache git python3 make g++
RUN npm install -g pnpm@9
COPY package.json pnpm-workspace.yaml ./
COPY packages/core ./packages/core
COPY apps/merchant-ledger ./apps/merchant-ledger
RUN pnpm install --no-frozen-lockfile
WORKDIR /work/apps/merchant-ledger
RUN pnpm exec vite build

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache git
COPY --from=builder /work/package.json /work/pnpm-workspace.yaml ./
COPY --from=builder /work/node_modules ./node_modules
COPY --from=builder /work/packages ./packages
COPY --from=builder /work/apps/merchant-ledger/package.json ./apps/merchant-ledger/package.json
COPY --from=builder /work/apps/merchant-ledger/node_modules ./apps/merchant-ledger/node_modules
COPY --from=builder /work/apps/merchant-ledger/dist ./apps/merchant-ledger/dist
COPY apps/merchant-ledger/server.js ./apps/merchant-ledger/server.js
EXPOSE 3000
ENV PORT=3000 HOST=0.0.0.0
WORKDIR /app/apps/merchant-ledger
# preload OpenTelemetry at runtime only (env-configured: OTEL_* vars).
CMD ["node", "--import", "@opentelemetry/auto-instrumentations-node/register", "server.js"]
