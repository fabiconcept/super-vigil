# syntax=docker/dockerfile:1
# Single image for api + worker (console is static output served by the api).
# Build: docker build -t ai-platform .
# Run:   docker run --env-file .env -p 4000:4000 ai-platform                 # api (migrates + seeds first)
#        docker run --env-file .env ai-platform node apps/worker/dist/index.js  # worker

FROM node:22-bookworm-slim AS base
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/console/package.json apps/console/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile

FROM base AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/console apps/console
COPY apps/worker apps/worker
RUN pnpm build

FROM node:22-bookworm-slim AS runtime
RUN corepack enable
WORKDIR /app
ENV NODE_ENV=production
# Workspace layout + node_modules + built dist for every package.
COPY --from=build /app /app
EXPOSE 4000
# Migrate + seed (idempotent) before serving; DATABASE_URL must be set.
CMD ["sh", "-c", "node db/db-migrate.mjs && node db/seed.mjs && node apps/api/dist/index.js"]
