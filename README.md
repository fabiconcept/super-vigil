# AI Operations Assistant

Always-on, model-agnostic platform assistant (see [Platform-PRD.md](Platform-PRD.md)).
Phase 0 + Phase 1: chat console, model adapter with fallback, MCP registry/runtime,
tiered approvals with email links, budgets/audit, background jobs, eval suite.

## Layout

```
apps/api       Fastify backend: auth, chat (SSE), approvals, MCP, settings, spend, audit
apps/console   React 19 + Vite + Tailwind SPA (served by the API in production)
apps/worker    Job runner: budget alerts, approval expiry, MCP health, session cleanup
packages/shared  Pure TS: types, risk tiers, scrubbing, budget math, permissions
db/            SQL migrations (schema_migrations) + seed script
evals/         30-task evaluation suite (PRD T1.8)
```

## Quick start (local)

Requirements: Node 22, pnpm 10, Postgres 16 + [pgvector](https://github.com/pgvector/pgvector).

```bash
pnpm install
cp .env.example .env            # set DATABASE_URL, SESSION_SECRET, DEV_LOGIN=1
pnpm db:migrate && pnpm db:seed
pnpm dev                        # API :4000 + console :5173 (proxied /api)
```

Open http://localhost:5173 — with `DEV_LOGIN=1` you can sign in locally as any
name/role without the main platform.

Without Docker, Postgres needs pgvector. If your package manager only ships
pgvector for other PG majors, build it from source against your `pg_config`:

```bash
git clone --branch v0.8.0 https://github.com/pgvector/pgvector.git /tmp/pgvector
make -C /tmp/pgvector PG_CONFIG=/path/to/pg_config -j4 install
```

## Docker

```bash
cp .env.example .env             # optional; compose overrides DATABASE_URL
docker compose up --build        # db (pgvector/pg16) + api :4000 + worker
```

The api container migrates + seeds (idempotent) on boot. The console is built
into the image and served by the API at `/`.

## Scripts

| command | what |
| --- | --- |
| `pnpm dev` | API + console dev servers |
| `pnpm build` | build shared, api, console, worker |
| `pnpm typecheck` / `pnpm lint` / `pnpm test` | tsc, eslint, vitest |
| `pnpm db:migrate` / `pnpm db:seed` | schema + idempotent seed |
| `pnpm eval:dry` | validate the 30-task eval suite |
| `pnpm eval` | run evals live (API up; `--id=`, `--filter=`, `--threshold=`) |

## Model roles

The assistant talks about roles (`strong` / `mid` / `cheap`), never model names.
Swap providers in `GET /api/settings` (owner) or `db/seed.mjs` — no code change.
Keys: `ANTHROPIC_API_KEY`, or `OPENAI_COMPAT_API_KEY` + `OPENAI_COMPAT_BASE_URL`
for OpenAI-compatible providers (Grok, DeepSeek, …). Fallback chain runs on
provider errors.

## Safety model (summary)

- **Risk tiers** decide the path: 0/1 run+audit, 2/3 → approval, 4 blocked, 5 never.
- **Approvals**: token stored hashed, 72h expiry, emailed link resolves in the
  console; approvers are gated by role/level (self-approval blocked tier 3+).
- **Kill switch** (owner): chat runs with zero tools.
- **Budget**: monthly limit per category; ≥100% blocks `background` + `code`;
  chat/incident always on; alerts at 50/80%.
- **Scrubbing**: secrets and sensitive values never reach the model or logs.

## CI

GitHub Actions (`.github/workflows/ci.yml`): typecheck → lint → unit tests →
eval dry-run → build → migrate/seed against a pgvector Postgres service
(checked twice for idempotency).
