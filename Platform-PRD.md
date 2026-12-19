# AI Operations Assistant — Product Requirements Document

Version 1.0 · December 19, 2026 · Owner: Platform owner · Status: Draft for review

## 1. Summary

An always-on, model-agnostic AI assistant that helps a small team with no developer run and maintain their platform. It chats with each team member, carries out platform tasks through MCPs, manages the platform’s GitHub repository (branches, commits, pull requests, merges), watches logs and heals the platform when something breaks, and runs scheduled work such as smart reminders and daily reports. It is hosted separately from the main platform, so it can still fix the platform when the platform is down.

**Why now.** The team has no developer. Bugs wait, new members take time to learn the app, and routine upkeep depends on the owner.

**Goals**

- G1 Reliable chat: every team member has a private thread, and the AI understands requests and carries them out through MCPs.
- G2 The AI fixes bugs end to end (investigate, change code, test, open a PR, merge, verify), and the owner approves only what is risky.
- G3 New team members become productive fast through AI-guided onboarding.
- G4 The platform watches itself: problems are detected, grouped, mitigated and, where possible, fixed without waking anyone.
- G5 Reminders and reports arrive on time, in-app and by email.
- G6 No lock-in: any model provider can be swapped by changing a setting.
- G7 Everything the AI does is logged, reversible where possible, and stoppable with one switch.

**Non-goals for v1:** external clients as users, regulated or sensitive data, voice, a mobile app, customer-facing chatbots, and any ability for the AI to change its own permissions or rules.

## 2. Users and key scenarios

- **Owner (admin):** configures models, rules, approvals and budget, and can see everything.
- **Team members (operators):** chat with the AI, receive reminders, and ask it to do platform tasks within their role. Target: 20 onboarded.
- **New team member:** needs a guided first week.
- **The AI:** acts as a dedicated service account. Every action is recorded as “AI Assistant, on behalf of \<person>”.

Key scenarios:

1. A team member types “add a note to Mr. Okafor’s contact and remind me Friday at 9”. The AI does both and confirms.
2. The owner says “add Sarah as an operator”. The AI prepares the invite, the owner approves, and Sarah gets a sign-in link and a guided tour.
3. A log error spikes. The AI groups it into one incident, alerts the owner, rolls back the last deploy if needed, opens a fix PR, and merges it once checks pass.
4. At 7:00 the owner receives a daily report in-app and by email.
5. The owner asks the Overseer thread “what is everyone working on, and what is stuck?”.

## 3. Decisions and assumptions

**Decided from your answers**

- Audience is your team only. Only the owner chooses models.
- The AI runs as its own service, separate from the platform.
- Models: Claude plus Grok and one or two Chinese models, behind an adapter. Model usage is capped at $100 per month.
- Channels: in-app, and email sent through Resend.
- The AI may merge and deploy small, safe fixes on its own under strict conditions (section 8). Everything else needs approval.
- No sensitive data lives on the platform. Source code and logs still go to model providers, so secrets are scrubbed first.

**Assumed. Change any of these.**

- A1 You build this with an AI coding tool, since there is no developer. The timeline assumes it.
- A2 The AI service runs as a Docker container on Railway or a VPS, with a separate Postgres database for the AI’s own data (threads, memory, jobs, audit). Railway is the easier start for a team without a developer; a VPS costs less but you maintain its updates, backups and security. The container moves between the two with no code change.
- A3 GitHub holds the code and GitHub Actions runs tests.
- A4 No staging environment or automated tests exist yet, so Phase 0 creates them.
- A5 Errors are captured with an error-tracking service (Sentry or similar) plus the host’s logs.
- A6 Each person sets their own timezone.
- A7 Approvers are non-technical, so every approval request is in plain language with a risk label and a preview. The AI reuses the platform’s existing admin roles and permission levels to decide who may ask for and approve what.

## 4. Architecture and hosting

1. **AI Service** (Node/TypeScript in a Docker container, on Railway or a VPS): API, orchestrator and agents, run as two processes: one for the web/API and one for the worker/scheduler.
2. **AI database** (Postgres with pgvector): threads, messages, memory, jobs, approvals, MCP registry, audit log and usage. A Postgres-based job queue keeps the stack small.
3. **Model adapter:** every model call goes through one layer (Vercel AI SDK, LiteLLM or OpenRouter), so providers are a setting.
4. **MCP runtime:** your platform MCP and any others run as separate processes, each with its own least-privilege credentials.
5. **Code sandbox:** an isolated container where the Code agent checks out the repo, edits, and runs tests. It holds no production secrets. Evaluate OpenCode as the engine for this agent, since it is open source and model-agnostic.
6. **Ops console:** a standalone web app, served by the AI service, for chat, approvals, incidents, jobs, spend, audit and the kill switch. A chat widget inside the main platform calls the same API. The console must work even when the main platform is down.
7. **Integrations:** a GitHub App (bot identity), Resend for email, the platform’s admin roles and permission levels (to decide who can ask and who can approve), the error and log source, and CI.

**Environments:** production, plus staging (a copy of the database and a preview deployment for every PR).

**Principle:** the main platform never depends on the AI to run. The AI reaches it only through MCPs, git, and read-only access to logs.

## 5. Agents and sub-agents

An orchestrator receives every request and hands work to specialists. Each specialist gets only the tools it needs.

- **Concierge (orchestrator):** understands the request, picks the specialist, tracks the task, asks for approvals. Mid-tier model.
- **Platform Ops agent:** runs MCP tools such as contacts, tests, PRD and Line of Sight. Mid-tier model.
- **Code agent:** reads the repo, plans, edits, tests, commits and opens PRs, inside the sandbox only. Strong model.
- **Monitor agent:** reads logs and errors, groups repeats, rates severity, opens incidents. Cheap model to scan, strong model to diagnose.
- **Healer agent:** runs the mitigation ladder and passes real bugs to the Code agent.
- **Scheduler agent:** turns requests into reminders and jobs, and creates workers from templates.
- **Reporter agent:** builds daily and weekly reports. Cheap model.
- **Librarian (memory agent):** compacts threads and writes the nightly digest for the Overseer. Cheap model.
- **Onboarding agent:** guides new team members.

Rules: sub-agents can delegate at most two levels deep; every task has a step limit and a cost limit; a sub-agent can never grant itself more tools.

## 6. Model strategy and budget

The system talks about roles, never model names. Settings map each role to a model.

| Role | Used for | Starting choice |
| --- | --- | --- |
| Strong | Planning, code changes, diagnosis | Claude Opus 5.5 |
| Mid | Chat, platform tasks, most sub-agents | Claude Sonnet 5.5 |
| Cheap | Log scanning, summaries, reports, reminder drafts | Claude Haiku 5.5, then trial Grok and Chinese models |

Rules:

- A model takes a role only after passing the evaluation set for that role.
- Code-changing and self-healing roles run only on models that pass the code evaluation.
- If a provider is down or rate-limited, the task retries on the fallback model.
- Secrets are scrubbed from code, logs and prompts before they leave the service.
- One prompt per role, with small per-model overrides where needed.

**Budget: $100 per month for model usage** (hosting and email are extra). Suggested split: chat $40, code and fixes $30, background work $20, reserve $10. Alerts at 50% and 80%. At 100%, background jobs pause first, and chat and incident response keep running until the owner decides. Using the cheap tier for bulk work keeps this realistic.

## 7. Threads and memory

**Threads**

- **Personal thread:** one per user, private to that user.
- **Ops thread:** the central place for app fixes and management: incidents, PRs, deploys, approvals and decisions. Visible to the owner and any admins.
- **Overseer thread:** owner only. It understands what is going on across all threads through summaries, and answers questions like “what is everyone working on?”. It flags blockers, duplicate requests and risks. New users are told that summaries of their threads are visible to the owner.

**Memory layers**

1. Working memory: the current conversation.
2. Thread memory: a rolling summary plus key facts for each thread.
3. User memory: role, preferences, recurring tasks, onboarding progress.
4. Platform knowledge: how the app works, runbooks, past incidents and decisions, shared by all agents.
5. Archive: the full raw history, searchable, never removed by compaction.

**Compaction rules**

- When a thread reaches about 70% of the model’s context, or at the end of each day, older turns are summarized into decisions, open tasks, people and entities, preferences and unresolved questions.
- Bulky tool output is cut down to a short result plus a reference to the archive.
- The most recent turns stay word for word.
- Summaries are versioned, so a bad one can be rolled back.
- Users can see and edit their memory notes, and can say “forget this”.
- Retrieval combines meaning-based and keyword search.
- A nightly Librarian job updates the Overseer’s digest.

## 8. Safety rules

**Autonomy tiers**

| Tier | What | Rule |
| --- | --- | --- |
| 0 | Reading anything permitted | Automatic |
| 1 | Low-risk writes: reminders, notes, own memory, task status | Automatic, logged |
| 2 | Data changes: edits to contacts, PRD, Line of Sight, assignments | One-tap approval; scheduled jobs batch these for later |
| 3 | Destructive or bulk: deletes, bulk updates, data migrations, user or role changes, settings | Owner approval with preview, plus automatic backup or soft delete |
| 4 | Code | Always a PR. Auto-merge only for the low-risk class below |
| 5 | Never allowed | Raw SQL writes, handling passwords or tokens, changing its own permissions or rules, disabling the audit log or kill switch, force-push, pushing directly to main |

Permissions follow the person asking, using the platform’s existing admin roles and permission levels: the AI can do for a person only what that person can already do in the platform, so an operator cannot trigger admin-only tools through it. Proposed approval rule, to confirm: Tier 2 can be approved by any admin whose level covers the item, and Tier 3 by the owner or a level 1 admin, as moving a PRD item to “Agreed” works today.

**Auto-merge conditions (all must be true)**

- CI passes and the staging preview’s health check passes.
- The change is small (about 150 lines or fewer, 5 files or fewer) and includes a test.
- It touches none of the protected areas: login and permissions, database migrations, environment and deploy settings, CI files, the AI’s own policy files, major dependency upgrades.
- It is not inside a freeze window.
- After deploy, the health check passes within 10 minutes, or the change is reverted automatically.

The owner can switch auto-merge off with one toggle.

**Rules for additions** (new MCPs, tools, workers, agents, integrations, dependencies)

- R1 Catalog only: the AI may install only what is in the owner-approved catalog. Anything else must be added to the catalog by the owner first.
- R2 Proposal card: every addition arrives as a card saying what it is, why, which tools it exposes, what data it touches and how to remove it.
- R3 Risk class: read-only additions need one tap; write additions need approval plus a trial on staging; anything involving credentials, spending or destructive actions is owner-only.
- R4 New additions start read-only or in dry-run mode, and widen only after a clean trial.
- R5 Least privilege: each addition gets its own credentials, stored in a secret store and never shown to a model.
- R6 Every addition is recorded in a registry with owner, version and risk labels, and is auto-disabled after repeated failures.
- R7 The AI can never add or change its own approval rules, tier settings or kill switch.

**Always on**

- Every action is audited: who asked, what ran, inputs, result, and before-values where possible.
- Text from users, logs, web pages and tool results is treated as data, never as instructions.
- A one-click kill switch pauses all AI actions.

## 9. Feature requirements

Priority: P0 must be in the first release, P1 follows soon after.

**9.1 Chat and platform tasks**

- FR-1 (P0) Every signed-in user has a private, persistent, streaming thread.
- FR-2 (P0) The AI uses MCP tools to read and change platform data within the requester’s role and permission level in the platform’s admin system.
- FR-3 (P0) Changes show a preview before they run and a confirmation after.
- FR-4 (P1) When a request is ambiguous, the AI asks one clear question instead of guessing on a change.
- FR-5 (P1) Undo for the last AI change where possible, using soft deletes and stored before-values.

**9.2 MCP management**

- FR-6 (P0) An MCP registry holds name, version, owner, tools labeled read, write or destructive, credential reference and status.
- FR-7 (P0) The AI can propose installing an MCP from the catalog, following the rules for additions.
- FR-8 (P1) Health checks, and auto-disable after repeated failures. Tool descriptions are treated as untrusted text.
- FR-9 (P1) A plain-language guide for each MCP, generated and shown to the team.

**9.3 Git and code**

- FR-10 (P0) The AI uses a GitHub App identity that cannot push to main.
- FR-11 (P0) The Code agent works in this order: understand, fix, add or update a test, run CI, commit, open a PR. The PR carries a plain-language summary: what changed, why, risk level, how to undo, and a preview link.
- FR-12 (P0) Branch protection requires a PR and passing CI, and the AI cannot bypass it.
- FR-13 (P0) Auto-merge follows section 8. Other PRs wait for the owner’s one-tap approval.
- FR-14 (P1) The full set of git actions is supported: branch, commit, push, PR, review comments, conflict resolution, revert, tags and release notes, issue triage. Force-push is never allowed.
- FR-15 (P1) A weekly dependency-update PR with a plain-language changelog.

**9.4 Monitoring and self-healing**

- FR-16 (P0) Logs and errors are ingested continuously. Repeats are grouped into one incident with a severity.
- FR-17 (P0) Severe incidents alert the owner in-app and by email within 5 minutes. Minor ones go into a digest so alerts stay meaningful.
- FR-18 (P0) The mitigation ladder: confirm it is real, then take safe actions (restart, roll back the last deploy, switch off a feature flag), then open a fix PR, then verify after deploy, then close with a write-up.
- FR-19 (P0) Circuit breaker: at most 2 fix attempts per incident, then hand over to the owner. Rollback goes only to the last known-good deploy.
- FR-20 (P1) Automatic health checks of key flows after every deploy, with automatic rollback on failure.
- FR-21 (P1) Each incident’s timeline and lessons are saved to platform knowledge.

**9.5 Scheduling, reminders and reports**

- FR-22 (P0) Reminders are created in plain language, with per-user timezones, quiet hours and snooze. Delivery is in-app and by email.
- FR-23 (P0) Smart behavior: no duplicates, reminders close together are batched, unacknowledged ones are re-sent, and repeated misses escalate to the owner.
- FR-24 (P0) A daily report at 7:00 (owner’s timezone), in-app and by email. It covers: platform health and incidents, changes made (PRs, deploys, auto-fixes), pending approvals, today’s reminders and overdue tests or tasks, new defects, team activity highlights, AI spend against budget, and recommended actions.
- FR-25 (P1) Workers: the AI can create a scheduled worker from a template (reminder, report, watcher, cleanup). A worker is a schedule, an instruction, allowed tools, a budget and an owner. Creation follows the rules for additions, and each worker can be paused or deleted from the console.
- FR-26 (P1) A weekly summary, and an optional personal digest per user.
- FR-27 (P1) Delivery tracking (sent, opened, acknowledged) with retries on failure.

**9.6 Onboarding**

- FR-28 (P0) The owner says “add Sarah as an operator”. The AI prepares the invite, the owner approves, and the AI creates the account with the chosen role and level in the platform’s admin system. A one-time sign-in link is emailed directly through Resend. Credentials never pass through the model.
- FR-29 (P0) The Onboarding agent greets the new member, explains their role, and walks them through a short checklist of real starter tasks with feedback.
- FR-30 (P1) Progress tracking, help when someone is stuck, and an onboarding dashboard for the owner.
- FR-31 (P1) Role changes and offboarding (revoking access) go through approval.

**9.7 Ops console**

- FR-32 (P0) Chat, approvals inbox, incident list, jobs, MCP registry, spend, audit viewer, model settings.
- FR-33 (P0) Kill switch: chat becomes read-only, jobs stop, and git actions are blocked.

## 10. Non-functional requirements

- **Availability:** the AI service is up at least 99% of the time, and the main platform works without it.
- **Speed:** first words of a reply in under 3 seconds; typical task done in under 30 seconds.
- **Security:** secrets in a secret store only; per-MCP credentials; per-user access checks on every call; scrubbed prompts; HTTPS everywhere.
- **Recoverability:** daily backups of the AI database, tested restore, and every deploy reversible.
- **Observability:** the AI service’s own logs, errors, costs and traces are visible in the console.
- **Simplicity for non-developers:** every approval and alert is in plain language, with a clear risk label.

## 11. Success metrics

| Metric | Target | Measured by |
| --- | --- | --- |
| Bugs fixed end to end by the AI (merged, verified, not reverted) | 10 within 60 days of Git go-live | PR and incident records |
| Team members onboarded | 20, with at least 80% needing no help from the owner | Onboarding dashboard |
| Time for a new member to complete their first real task | Under 15 minutes | Onboarding timestamps |
| Chat tool-call success | At least 95% | Audit log |
| Pass rate on the sample-task evaluation set | At least 90%, re-run on every release | Evaluation runs |
| Reply speed | First words under 3 seconds | Service logs |
| Data shown to the wrong user | 0 | Red-team tests and audit |
| Correct recall after memory compaction | At least 90% | Recall test set |
| Fix PRs merged with no human edits | At least 70% | Git history |
| Auto-merged changes later reverted | 10% or less | Git history |
| Time to detect a severe incident | Under 5 minutes | Incident timestamps |
| Time to mitigate a severe incident (automatic actions) | Under 15 minutes | Incident timestamps |
| Incidents resolved without a human writing code | At least 50% | Incident records |
| Reminders delivered on time (within 1 minute) | At least 99% | Delivery log |
| Daily report delivered by 7:00 | At least 95% of days | Delivery log |
| Destructive or bulk actions run without approval | 0 | Audit log |
| Actions recorded in the audit log | 100% | Audit check |
| Model spend | $100 per month or less | Usage tracking |
| Switching a role to another provider | Under 1 hour, no code change, evaluation passed | Swap test |

## 12. Roadmap and to-dos

Sizes: S is up to half a day, M is 1 to 2 days, L is 3 days or more. The weeks assume you build with an AI coding tool and work on this full time. Chat with MCP access should be usable by the end of Week 2.

**Phase 0: Foundations (Week 1)**

- T0.1 Create the GitHub App (bot identity) and turn on branch protection for main (You · S)
- T0.2 Set up the Railway project and a separate Postgres database for the AI (You · S)
- T0.3 Create provider API keys with spending limits, and a Resend account with your sending domain verified (You · S)
- T0.4 Fix the existing MCP server: make db\_query truly read-only, stop the model choosing actor\_id, fix the contact-delete file removal (Build · S)
- T0.5 Create the AI Assistant account, exclude it from test assignments, and decide whether level 1 or level 5 should mean the most access, since the platform currently mixes the two (You + Build · S)
- T0.6 Add CI to the main platform: lint, type-check, basic tests (Build · M)
- T0.7 Create staging: copy database, per-PR preview deployments (Build · M)
- T0.8 Connect error tracking and log access (Build · M)
- T0.9 Write the audit log, secret scrubbing and kill switch foundations (Build · M)

**Phase 1: Core chat and MCPs (Weeks 1–2)**

- T1.1 Model adapter and role-to-model settings, with a fallback model (Build · M)
- T1.2 MCP registry and runtime, with each tool labeled by risk tier (Build · M)
- T1.3 Approval engine: approvals inbox in-app, plus email approval links sent through Resend, with approvers decided by the platform’s permission levels (Build · L)
- T1.4 Chat service with sign-in, per-user threads and streaming (Build · L)
- T1.5 Ops console shell and the chat widget for the main platform (Build · M)
- T1.6 Connect to the platform’s admin roles and permission levels, so the AI can only do what the requester can (Build · M)
- T1.7 Cost tracking, budget alerts and caps (Build · M)
- T1.8 Evaluation set v1: 30 sample tasks across chat and MCP use (Build · M)

**Phase 2: Memory and threads (Weeks 2–3)**

- T2.1 Message storage, archive and search (Build · M)
- T2.2 Compaction: rolling summaries, tool-output trimming, versioning (Build · L)
- T2.3 User memory and platform knowledge, with edit and forget controls (Build · M)
- T2.4 Ops thread (Build · S)
- T2.5 Librarian nightly job and the Overseer thread, with the privacy notice (Build · M)
- T2.6 Recall tests and cross-user leak tests (Build · M)

**Phase 3: Scheduling, reminders and reports (Weeks 3–4)**

- T3.1 Job definitions and worker runner (Build · L)
- T3.2 Reminders: plain-language creation, timezones, quiet hours, snooze, batching, re-nudges, escalation (Build · L)
- T3.3 Delivery tracking, bounce handling and retries through Resend (Build · M)
- T3.4 Daily report and weekly summary (Build · M)
- T3.5 Worker templates, and worker creation under the rules for additions (Build · M)

**Phase 4: Onboarding (Weeks 4–5)**

- T4.1 Gated invite tool that emails a one-time sign-in link, with the token never entering the model’s context (Build · M)
- T4.2 Onboarding agent, role-based starter checklist and feedback (Build · L)
- T4.3 Onboarding dashboard and per-MCP usage guides (Build · M)
- T4.4 Pilot with 3 team members and fix what confuses them (You · M)

**Phase 5: Git and code (Weeks 5–6)**

- T5.1 Code sandbox with repo checkout and test running (Build · L)
- T5.2 Code agent: branch, edit, test, commit, push, PR with plain-language summary (Build · L)
- T5.3 Risk check and auto-merge conditions, plus the protected-paths list (Build · M)
- T5.4 Revert and rollback flow, and release notes (Build · M)
- T5.5 Code evaluation set: 15 real or seeded bugs (Build · M)
- T5.6 Weekly dependency-update PR (Build · S)

**Phase 6: Monitoring and self-healing (Weeks 6–8)**

- T6.1 Log and error ingestion, grouping and severity (Build · L)
- T6.2 Incident records, alert rules and the daily digest for minor issues (Build · M)
- T6.3 Mitigation ladder: restart, rollback, feature-flag off (Build · L)
- T6.4 Fix-PR handoff, post-deploy health checks and the circuit breaker (Build · L)
- T6.5 Practice drills: break staging on purpose and check the response (You + Build · M)
- T6.6 Incident write-ups saved to platform knowledge (Build · S)

**Phase 7: Hardening and launch (Weeks 8–9)**

- T7.1 Prompt-injection and permission red-team tests (Build · M)
- T7.2 Evaluate Grok and Chinese models for the cheap and mid roles, and promote the ones that pass (Build · M)
- T7.3 Backup and restore test (Build · S)
- T7.4 Runbooks and a short owner’s guide (Build · M)
- T7.5 Go-live checklist and a two-week watch period with auto-merge limited to the smallest changes (You · M)

## 13. Risks

| Risk | Mitigation |
| --- | --- |
| Prompt injection through contact notes, defect text or logs | Treat all such text as data; role-based tools; approvals for writes; red-team tests |
| A bad auto-merge breaks the platform | Strict conditions, health check, automatic revert, auto-merge toggle |
| Self-healing loops or makes things worse | Circuit breaker of 2 attempts, rollback only to known-good, owner alert |
| Costs run away | Per-role budgets, hard cap, cheap models for bulk work |
| Memory leaks one user’s content to another | Per-user scoping, leak tests, owner-only Overseer |
| Approvers rubber-stamp without understanding | Plain-language summaries, risk labels, previews, fewer approvals via safe automation |
| Provider outage or policy change | Fallback model, adapter, evaluation set |
| Code and logs sent to outside providers | Secret scrubbing, per-role provider rules, option of a self-hosted model later |
| The owner is the single admin | Name a backup admin and a recovery path |
| The AI service goes down | The platform runs without it; the console and alerts are independent |

## 14. Open questions

- Is the main platform on a VPS or Railway today, and where do its logs live? This decides how logs are read and how rollback works.
- Which domain should Resend send from?
- Does the proposed approval rule in section 8 match how you want approvals to work?
- How many team members exist now, and in which timezones?
- Which MCPs go into the first catalog?
- Which Grok and Chinese models do you want to trial first?
- Is there a backup admin?
- Is there anything that should be a hard freeze period (for example month-end)?
