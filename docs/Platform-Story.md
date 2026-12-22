# The Full Story of the AI Operations Assistant

*Plain-English narrative of what this platform is, why it exists, how it works, and where it stands. Companion to [Platform-PRD.md](../Platform-PRD.md).*

---

## The problem it solves

Imagine a small business — say a team of 20 people running a contacts/CRM-style app — with **no developer on staff**. Bugs pile up. New hires take weeks to get productive. Every little change, every report, every reminder depends on one overworked owner (or an outside dev you pay by the hour). Things break and nobody notices until a customer complains.

This platform is an **always-on AI employee that runs and maintains the software for them**. Not a chatbot bolted onto the app — a separate, self-contained service that can talk to the team, do real work, and **fix the app even when the app is broken**. That last part is the key design idea: it lives *outside* the platform it takes care of, the way a mechanic doesn't need your car to start in order to fix it.

---

## What it actually is, in plain terms

Think of it as **four products in one**:

### 1. A private AI assistant for every team member

Each person gets their own private chat thread. You talk to it like a competent colleague: *"add a note to Mr. Okafor's contact and remind me Friday at 9"* — and it does both, then confirms. It can read and change data in the main app, but **only within your permissions**: if you're an operator, it can't do admin-only things through you. Every request shows a preview before it runs and a confirmation after.

There are also two special shared threads:

- **Ops thread** — the control room where fixes, approvals, deploys and decisions live (admins only).
- **Overseer thread** — owner only. It reads *summaries* of everyone's conversations and answers questions like *"what is everyone working on, and what's stuck?"* — spotting blockers, duplicate requests and risks.

### 2. A code-writing, merging robot

The AI can actually fix bugs end-to-end: read the code, diagnose, write a fix, write a test, run the checks, push a branch, open a pull request with a plain-English summary (*what changed, why, risk level, how to undo*), and — if the change is small and safe — **merge it all by itself**. Risky changes wait for the owner's one-tap approval. It never pushes straight to `main`; branch protection makes that impossible even if the AI went rogue.

It also does housekeeping: a weekly PR that bumps safe dependency updates, reverts when something goes wrong, writes release notes.

### 3. A self-healing monitoring system

This is the "watch itself" layer:

- **Ingest** — errors and logs stream in from the app and the API (including the AI service's *own* errors).
- **Group** — 500 copies of the same error become **one incident**, not 500 alerts. It's smart about it: strips out the parts that change every time (IDs, paths, timestamps) so "user 4829 failed" and "user 9931 failed" count as the same problem.
- **Rate severity** — info / minor / major / critical. Repeats push severity up (20+ occurrences → at least major, 100+ → critical).
- **Alert smart** — major/critical incidents page the owner **in-app and by email within 5 minutes**, but only *once per severity level* (no alert storms). Minor stuff rolls into a daily digest so alerts stay meaningful. Custom alert rules with cooldowns are supported.
- **Mitigation ladder** — when something breaks: confirm it's real → try safe moves (restart the service, roll back the last deploy, switch off a feature flag) → if that's not enough, hand it to the code agent for a fix PR → verify after deploy → close with a written write-up saved to shared knowledge so the AI *learns* from it.
- **Safety rails** — a **circuit breaker**: max 2 fix attempts per incident, then it stops and hands over to the owner (never an infinite loop of the AI making things worse). Rollback only goes to the *last known-good* deploy, never blind. After every deploy, health checks run automatically and it **rolls itself back if the app is sick**.

### 4. A secretary: reminders, reports, onboarding

- **Reminders** in plain language, with timezones, quiet hours, snooze, batching, re-nudges, and escalation if you keep ignoring them. Delivered in-app and by email.
- **Daily report at 7:00** (owner's timezone): platform health, what changed, pending approvals, today's reminders, AI spend vs. budget, recommended actions.
- **Onboarding** — the owner says *"add Sarah as an operator"*, the AI prepares the invite, owner approves, Sarah gets a one-time sign-in link by email (credentials **never** pass through the AI), and a guide walks her through a checklist of real starter tasks. Target: new person productive in under 15 minutes.

---

## How it's built (the machinery, plainly)

```
┌─────────────────────────────────────────────────────┐
│  AI Service (separate from the main app)            │
│  ┌───────────┐  ┌──────────┐  ┌──────────────────┐  │
│  │ Web/API   │  │ Worker   │  │ Ops Console (web) │  │
│  │ process   │  │/scheduler│  │ chat, approvals,  │  │
│  │           │  │ process  │  │ incidents, spend, │  │
│  │           │  │          │  │ audit, kill switch│  │
│  └─────┬─────┘  └────┬─────┘  └──────────────────┘  │
│        └──────┬──────┘                              │
│         its own Postgres DB (threads, memory, jobs,  │
│         approvals, audit, usage)                     │
└──────────┬───────────────────────┬──────────────────┘
           │                       │
     model adapter          connectors (MCPs):
     (any provider,         main app's data, GitHub,
      one setting)          email (Resend), logs/CI
```

Key architectural choices, explained:

- **It's hosted separately** (a Docker container on Railway or a VPS, with its own database). If the main app melts down, the AI and its console still run — that's how it can diagnose and fix the outage.
- **Model-agnostic by design.** Everything goes through one adapter layer. The system only ever talks about *roles* — **Strong** (writing code, diagnosing), **Mid** (chat, most tasks), **Cheap** (scanning logs, summaries, reports). Settings map roles to actual models (Claude now; Grok and Chinese models to be trialed). A model only gets a role after passing an evaluation set for it. Budget: **$100/month total** for model usage, with alerts at 50%/80% and a hard stop at 100% (background jobs pause first; chat and incident response keep going until the owner decides).
- **The "MCPs" are just connectors** — little bridge programs with least-privilege credentials that let the AI touch the main app's data (contacts, PRD, etc.), GitHub, email, and logs. Each is registered, labeled by risk (read / write / destructive), health-checked, and auto-disabled if it keeps failing.
- **The code agent works in a sandbox** — an isolated temp clone of the repo with *no production secrets*, where it edits and runs tests. It physically cannot push to `main`.
- **A job queue lives in Postgres** (no extra infrastructure) and powers the worker/scheduler: reminders, reports, watchers, cleanups.

### The safety model — the heart of the design

Everything is sorted into **autonomy tiers**:

| Tier | What | Rule |
|---|---|---|
| 0 | Reading | Automatic |
| 1 | Low-risk writes (reminders, notes) | Automatic, logged |
| 2 | Data edits (contacts, PRD) | One-tap approval |
| 3 | Destructive/bulk (deletes, role changes) | Owner approval + backup/soft-delete |
| 4 | Code | Always a PR; auto-merge only for small safe ones |
| 5 | **Never** | Raw SQL writes, touching passwords/tokens, changing *its own* rules, disabling audit/kill switch, force-push |

**Auto-merge** only fires when *all* of these hold: CI green + preview health check green, change ≤ ~150 lines / 5 files **and includes a test**, touches nothing protected (auth, migrations, deploy config, CI, its own policy files), not in a freeze window, and post-deploy health check passes within 10 minutes or it reverts itself. One toggle kills auto-merge entirely.

Plus three always-on guarantees:

1. **Everything is audited** — who asked, what ran, inputs, result, before-values.
2. **All outside text is data, never instructions** — a malicious note in a contact field can't command the AI (prompt-injection defense; red-team tests come in Phase 7).
3. **One-click kill switch** — chat goes read-only, jobs stop, git actions blocked.

Memory works like a human's: current conversation → per-thread summaries → per-user preferences → **shared platform knowledge** (how the app works, runbooks, past incidents) → a raw archive that's never deleted. Threads get compacted when they fill up, summaries are versioned (a bad one can be rolled back), users can say "forget this", and cross-user leak tests guard against one person's data reaching another.

---

## The story so far — what's been built (Phases 0–6 complete)

**Phase 0 — Foundations.** The MCP server was hardened (read-only queries, no model-chosen identities, fixed a file-deletion bug), an AI service account was created, **CI was added** (lint, typecheck, tests), audit log + secret scrubbing + kill switch foundations, and the UQC repo (the "universal contact quick capture" side project) got its own Phase 0: CI green, agent CLI, Neon database seeded.

**Phase 1 — Chat & connectors.** Model adapter with roles + fallback, MCP registry/runtime with risk labels, approval engine (in-app inbox + email approval links), streaming per-user chat, console shell, permission plumbing so the AI only does what *you* can do, cost tracking/budget caps, evaluation set.

**Phase 2 — Memory.** Message archive + search, compaction with versioned summaries, user memory + platform knowledge with edit/forget controls, Ops thread, nightly Librarian job feeding the Overseer thread, recall tests and cross-user leak tests.

**Phase 3 — Scheduling.** Job definitions + worker runner, full reminder system (timezones, quiet hours, snooze, batching, re-nudges, escalation), delivery tracking with retries, daily report + weekly summary, worker templates gated by the rules-for-additions.

**Phase 4 — Onboarding.** One-time sign-in invites (token never enters the model's context), onboarding agent with role-based checklists, owner dashboard, per-MCP usage guides. *(Pilot with 3 real team members — T4.4 — still pending, that's the owner's task.)*

**Phase 5 — Code agent.** Isolated sandbox (clone, scrubbed env, timeouts, branch guards), the full run lifecycle (queued → running → pushed → PR → merged/failed), risk-check auto-merge with protected paths, revert + release notes, a **15-bug evaluation fixture set**, weekly dependency PRs. Tests: the mini-app ships with 15 seeded bugs, each provably failing exactly one test until fixed.

**Phase 6 — Self-healing.** Everything described in "monitoring" above: ingestion + fingerprint grouping, severity + escalation, baseline/rule alerting with cooldowns, digest job, mitigation ladder with honest failure modes (e.g., if no restart webhook is configured it says `restart_not_configured` instead of faking success), circuit breaker at 2 attempts, deploy registry with one-live invariant + auto health checks + rollback-to-known-good, incident write-ups saved to platform knowledge, chat tool for incidents, and the console Incidents view. **144/144 tests, CI green.**

Along the way two real bugs were caught by the new tests (severity never escalating on repeats; fingerprints not grouping timestamps) and a pre-existing race condition in the dependency-update job that could crash the test suite under load was fixed.

---

## What's left

**Owner tasks (need a human):**

- **T0.1–T0.3, T0.7–T0.9** — GitHub App + branch protection, Railway hosting, **API keys with spending limits** (this one blocks *all* live model runs — right now everything is tested with stubs), staging environment, error tracking connection.
- **T4.4** — pilot onboarding with 3 real team members.
- **T6.5** — the practice drill: *deliberately break staging and watch the self-healing system respond* (needs staging to exist, or run it locally).
- **T7.5** — go-live checklist + two-week watch period.

**Remaining build tasks (Phase 7, hardening):**

- **T7.1** — red-team tests: prompt injection, permission leaks (target: *zero* data shown to the wrong user).
- **T7.2** — evaluate Grok and Chinese models for the cheap/mid roles, promote winners.
- **T7.3** — backup & restore test (prove the daily backup actually restores).
- **T7.4** — runbooks + a short owner's guide.

---

## What success looks like

After 60 days live:

- **10 bugs fixed end-to-end by the AI** (merged, verified, not reverted)
- 70%+ of fix PRs merged with zero human edits
- ≤10% of auto-merged changes ever rolled back
- 20 people onboarded with 80% never needing the owner's help
- First real task in under 15 minutes
- Severe incidents detected in <5 minutes, mitigated in <15
- 99% of reminders on time; daily report by 7:00 on 95% of days
- 100% of actions audited; zero destructive actions without approval
- **$0 over the $100/month model budget**

In one sentence: **a small team without a developer gets a tireless, budget-capped, permission-respecting, audit-logged AI operator that chats with everyone, ships safe code by itself, wakes the owner only for what matters, and heals the platform while it sleeps — with a kill switch always within reach.**
