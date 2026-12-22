import { jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import {
  hasRequiredRole,
  scrub,
  type Identity,
  type SseEvent,
} from "@ai/shared";
import { query, queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import {
  CONCIERGE_SYSTEM_PROMPT,
  OVERSEER_SYSTEM_PROMPT,
} from "../model/prompts.js";
import { startStream } from "../model/adapter.js";
import { costUsd } from "../model/pricing.js";
import { recordUsage } from "../usage.js";
import { listServers, getServer, inferRisk } from "../mcp/registry.js";
import { mcpRuntime } from "../mcp/runtime.js";
import { gatedToolExecute, type ToolMeta } from "../mcp/gating.js";
import { maybeCompact, trimForPrompt } from "./compaction.js";
import { buildContextSections } from "./context.js";
import {
  acknowledgeReminder,
  cancelReminder,
  createReminder,
  listReminders,
  snoozeReminder,
} from "../scheduling/reminders.js";
import { handleCreateWorker } from "../routes/workers.js";
import { handleInviteMember } from "../routes/onboarding.js";
import { startCodeRun, getCodeRun } from "../code/agent.js";
import { requestMerge } from "../code/merge.js";
import { startRevertRun } from "../code/revert.js";
import { releaseNotes } from "../code/notes.js";
import {
  getIncident,
  incidentLogs,
  listIncidents,
} from "../observability/incidents.js";
import { circuitOpen } from "../observability/fix.js";
import {
  completeOnboardingTask,
  getOnboardingStatus,
  onboardingContext,
} from "../onboarding/checklist.js";

export interface ThreadRow {
  id: string;
  kind: "personal" | "ops" | "overseer";
  user_id: string | null;
  title: string | null;
  summary: string | null;
}

export async function getThread(id: string): Promise<ThreadRow | null> {
  return queryOne<ThreadRow>(
    "SELECT id, kind, user_id, title, summary FROM threads WHERE id = $1",
    [id],
  );
}

/** Personal threads are private; ops needs admin; overseer is owner-only. */
export function authorizeThread(thread: ThreadRow, identity: Identity): void {
  const deny = (msg: string) => {
    const err = new Error(msg) as Error & { statusCode: number };
    err.statusCode = 403;
    throw err;
  };
  if (thread.kind === "personal" && thread.user_id !== identity.userId) {
    deny("This thread belongs to someone else");
  }
  if (thread.kind === "ops" && identity.platformRole !== "admin") {
    deny("The Ops thread is visible to admins");
  }
  if (thread.kind === "overseer" && !identity.isOwner) {
    deny("The Overseer thread is owner-only");
  }
}

export async function ensurePersonalThread(identity: Identity): Promise<string> {
  const existing = await queryOne<{ id: string }>(
    "SELECT id FROM threads WHERE kind = 'personal' AND user_id = $1",
    [identity.userId],
  );
  if (existing) return existing.id;
  const { rows } = await query<{ id: string }>(
    `INSERT INTO threads (kind, user_id, title) VALUES ('personal', $1, $2) RETURNING id`,
    [identity.userId, `${identity.name}'s thread`],
  );
  return rows[0]!.id;
}

/**
 * The shared Ops and Overseer threads (PRD §7): exactly one of each, created
 * on first listing so admins and the owner always see them (T2.4).
 */
export async function ensureSharedThread(
  kind: "ops" | "overseer",
): Promise<string> {
  const existing = await queryOne<{ id: string }>(
    "SELECT id FROM threads WHERE kind = $1",
    [kind],
  );
  if (existing) return existing.id;
  const { rows } = await query<{ id: string }>(
    `INSERT INTO threads (kind, title) VALUES ($1, $2)
     ON CONFLICT (kind) WHERE kind IN ('ops','overseer') DO NOTHING
     RETURNING id`,
    [kind, kind === "ops" ? "Ops" : "Overseer"],
  );
  if (rows[0]) return rows[0].id;
  const retry = await queryOne<{ id: string }>(
    "SELECT id FROM threads WHERE kind = $1",
    [kind],
  );
  if (!retry) throw new Error(`failed to ensure ${kind} thread`);
  return retry.id;
}

/** Latest nightly digest for the Overseer (written by the Librarian job). */
async function overseerDigestSection(): Promise<string> {
  const row = await queryOne<{ title: string; content: string }>(
    `SELECT title, content FROM platform_knowledge
      WHERE kind = 'digest' ORDER BY updated_at DESC LIMIT 1`,
  );
  if (!row) {
    return "\n\n## Nightly digest\nNo digest yet — it appears after the Librarian's first run.";
  }
  return `\n\n## Nightly digest (${row.title})\n${row.content}`;
}

async function insertMessage(
  threadId: string,
  role: "user" | "assistant" | "tool",
  content: string,
  extra: {
    toolName?: string;
    model?: string;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
  } = {},
): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO messages (thread_id, role, content, tool_name, model, tokens_in, tokens_out, cost_usd)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      threadId,
      role,
      content,
      extra.toolName ?? null,
      extra.model ?? null,
      extra.tokensIn ?? 0,
      extra.tokensOut ?? 0,
      (extra.costUsd ?? 0).toFixed(6),
    ],
  );
  await query("UPDATE threads SET updated_at = now() WHERE id = $1", [threadId]);
  return rows[0]!.id;
}

async function loadHistory(threadId: string, limit = 40): Promise<ModelMessage[]> {
  const { rows } = await query<{ role: string; content: string }>(
    `SELECT role, content FROM messages
      WHERE thread_id = $1 AND role IN ('user', 'assistant')
      ORDER BY seq DESC LIMIT $2`,
    [threadId, limit],
  );
  return rows
    .reverse()
    .map((r) =>
      r.role === "user"
        ? { role: "user" as const, content: trimForPrompt(r.content) }
        : { role: "assistant" as const, content: trimForPrompt(r.content) },
    );
}

/**
 * Builds the tool set the model may use for this turn: only active MCP
 * servers, only tools enabled in the registry, only tools whose required
 * role the requester holds, never tier 5. Each execute goes through the
 * autonomy-tier gate.
 */
async function buildTools(
  identity: Identity,
  threadId: string,
  emit: (e: SseEvent) => void,
): Promise<ToolSet> {
  const tools: ToolSet = {};

  // Built-in personal tools (Tier 1: automatic, logged). Reminders are the
  // Scheduler's plain-language surface (FR-22/FR-23); propose_worker follows
  // the rules for additions (R2: owner approval card).
  const runBuiltin = async <T>(
    name: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>,
  ): Promise<T | { status: string; message: string }> => {
    emit({ type: "tool_call", server: "builtin", tool: name, args, risk_tier: 1 });
    try {
      const result = await fn();
      emit({
        type: "tool_result",
        server: "builtin",
        tool: name,
        result,
        truncated: false,
      });
      return result;
    } catch (err) {
      const message = `Tool failed: ${String(err).slice(0, 500)}`;
      emit({ type: "tool_result", server: "builtin", tool: name, result: message, truncated: false });
      return { status: "error", message };
    }
  };

  tools["create_reminder"] = tool({
    description:
      "Create a reminder for the current user. due_at must be ISO 8601 with the user's UTC offset " +
      "(compute it from their local time, e.g. 2026-12-20T09:00:00+01:00). Automatic, logged.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        text: { type: "string", description: "What to be reminded about, plain language" },
        due_at: { type: "string", description: "ISO 8601 with UTC offset" },
      },
      required: ["text", "due_at"],
    }),
    execute: async (args) =>
      runBuiltin("create_reminder", args, async () => {
        const reminder = await createReminder({
          userId: identity.userId,
          threadId,
          text: String(args.text ?? ""),
          dueAt: String(args.due_at ?? ""),
          createdBy: identity.userId,
          actorName: identity.name,
          onBehalfOf: `AI Assistant, on behalf of ${identity.name}`,
        });
        return {
          status: "ok",
          reminder_id: reminder.id,
          due_at: reminder.due_at,
          timezone: reminder.timezone,
        };
      }),
  });

  tools["list_reminders"] = tool({
    description: "List the current user's reminders (upcoming first).",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Optional filter: pending | snoozed | delivered | acknowledged | cancelled | escalated",
        },
      },
    }),
    execute: async (args) =>
      runBuiltin("list_reminders", args, async () => {
        const rows = await listReminders(identity.userId, {
          status: typeof args.status === "string" ? args.status : undefined,
        });
        return rows.slice(0, 20).map((r) => ({
          id: r.id,
          text: r.text,
          due_at: r.due_at,
          status: r.status,
        }));
      }),
  });

  tools["snooze_reminder"] = tool({
    description: "Snooze a reminder (default 10 minutes). Only the owner of the reminder can.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "string", description: "Reminder id" },
        minutes: { type: "number", description: "Minutes to snooze (default 10)" },
      },
      required: ["id"],
    }),
    execute: async (args) =>
      runBuiltin("snooze_reminder", args, async () => {
        const result = await snoozeReminder(
          String(args.id ?? ""),
          identity.userId,
          typeof args.minutes === "number" ? args.minutes : 10,
        );
        if (result.error) return { status: result.error };
        return { status: "ok", snooze_until: result.reminder?.snooze_until };
      }),
  });

  tools["acknowledge_reminder"] = tool({
    description: "Mark a reminder as acknowledged — the user has seen it.",
    inputSchema: jsonSchema({
      type: "object",
      properties: { id: { type: "string", description: "Reminder id" } },
      required: ["id"],
    }),
    execute: async (args) =>
      runBuiltin("acknowledge_reminder", args, async () => {
        const result = await acknowledgeReminder(String(args.id ?? ""), identity.userId);
        if (result.error) return { status: result.error };
        return { status: "ok" };
      }),
  });

  tools["cancel_reminder"] = tool({
    description: "Cancel a pending or delivered reminder.",
    inputSchema: jsonSchema({
      type: "object",
      properties: { id: { type: "string", description: "Reminder id" } },
      required: ["id"],
    }),
    execute: async (args) =>
      runBuiltin("cancel_reminder", args, async () => {
        const result = await cancelReminder(String(args.id ?? ""), identity.userId);
        if (result.error) return { status: result.error };
        return { status: "ok" };
      }),
  });

  tools["propose_worker"] = tool({
    description:
      "Propose a scheduled worker from the owner-approved catalog (templates: reminder, report, watcher, cleanup). " +
      "Non-owners create a proposal the owner must approve; the owner activates it directly in dry-run mode.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        template: { type: "string", enum: ["reminder", "report", "watcher", "cleanup"] },
        name: { type: "string", description: "Short display name" },
        instruction: { type: "string", description: "What the worker should do, plain language" },
        schedule_cron: { type: "string", description: "5-field cron, e.g. 0 7 * * *" },
        timezone: { type: "string", description: "IANA timezone for the schedule" },
      },
      required: ["template"],
    }),
    execute: async (args) =>
      runBuiltin("propose_worker", args, async () => {
        const result = await handleCreateWorker(identity, {
          template: String(args.template ?? ""),
          name: typeof args.name === "string" ? args.name : undefined,
          instruction: typeof args.instruction === "string" ? args.instruction : undefined,
          schedule_cron: typeof args.schedule_cron === "string" ? args.schedule_cron : undefined,
          timezone: typeof args.timezone === "string" ? args.timezone : undefined,
        });
        if ("error" in result) return { status: "error", message: result.error };
        return {
          status: result.approval ? "proposed" : "active",
          worker_id: result.worker.id,
          dry_run: result.worker.dry_run,
          approval_id: result.approval?.id ?? null,
          note: result.approval
            ? "Proposal sent to the owner for approval (R2)."
            : "Activated in dry-run mode; the owner can widen it after a clean trial.",
        };
      }),
  });

  // FR-28: tier-3 gated invite. The one-time link is minted and emailed only
  // after the owner approves — no token ever exists in the model's context.
  if (identity.platformRole === "admin") {
    tools["invite_member"] = tool({
      description:
        "Invite a new team member. Prepares the invite and asks the owner to approve it (tier 3, user/role change); " +
        "on approval the account is created in the platform and a one-time sign-in link is emailed directly. " +
        "Tokens and passwords never appear in chat — never ask for them.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          name: { type: "string", description: "Their full name" },
          email: { type: "string", description: "Where the one-time sign-in link goes" },
          role: { type: "string", enum: ["admin", "operator"] },
          level: { type: "number", description: "Platform experience level 1–5 (optional)" },
        },
        required: ["name", "email", "role"],
      }),
      execute: async (args) =>
        runBuiltin("invite_member", args, async () => {
          const result = await handleInviteMember(identity, {
            name: args.name,
            email: args.email,
            role: args.role,
            level: args.level,
          });
          if ("error" in result) return { status: "error", message: result.error };
          return {
            status: "approval_pending",
            approval_id: result.approval.id,
            invite_id: result.invite_id,
            message:
              "Invite prepared. Nothing was created yet — it waits for the owner's approval (tier 3). " +
              "Tell them it is in the Approvals inbox; once approved, the sign-in link is emailed directly.",
          };
        }),
    });

    tools["code_task"] = tool({
      description:
        "Ask the Code agent to make a code change (fix a bug, small feature, test). It works in an isolated sandbox: " +
        "understands the code, changes it, adds or updates a test, verifies the suite, commits on a feature branch and " +
        "opens a PR with a plain-language summary. It never pushes to main. Returns a run id — follow up with code_status.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "What to change, in plain language: the problem, where it lives if known, and what 'done' looks like",
          },
        },
        required: ["task"],
      }),
      execute: async (args) =>
        runBuiltin("code_task", args, async () => {
          const result = await startCodeRun({ task: args.task, requester: identity });
          if ("error" in result) return { status: "error", message: result.error };
          return {
            status: "queued",
            run_id: result.run_id,
            message:
              "Code run started in the sandbox. It takes a few minutes: understand → change → test → commit → PR. " +
              "Use code_status to check on it; the PR link arrives as a notification when it is open.",
          };
        }),
    });

    tools["code_status"] = tool({
      description:
        "Status of a Code agent run started with code_task: lifecycle, branch, PR link, test result, diff size and the plain-language summary.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          run_id: { type: "string", description: "The run id returned by code_task" },
        },
        required: ["run_id"],
      }),
      execute: async (args) =>
        runBuiltin("code_status", args, async () => {
          const run = await getCodeRun(args.run_id);
          if (!run) return { status: "error", message: "unknown run_id" };
          return {
            status: run.status,
            run_id: run.id,
            branch: run.branch,
            pr_url: run.pr_url,
            tests_passed: run.tests_passed,
            risk: run.risk,
            protected_paths: run.protected_paths,
            diff: { files: run.diff_files, added: run.diff_added, deleted: run.diff_deleted },
            summary: { what: run.summary_what, why: run.summary_why, undo: run.summary_undo },
            error: run.error,
          };
        }),
    });

    tools["git_merge"] = tool({
      description:
        "Merge a finished Code run's branch/PR (T5.3). Merges immediately when the owner's auto-merge " +
        "toggle is on and every low-risk condition holds; otherwise it opens a tier-4 owner approval with a " +
        "plain-language preview. Never merges while the kill switch is on.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          run_id: { type: "string", description: "The run id from code_task" },
        },
        required: ["run_id"],
      }),
      execute: async (args) =>
        runBuiltin("git_merge", args, async () => {
          const result = await requestMerge(args.run_id, identity);
          if ("error" in result) {
            return {
              status: "error",
              message: result.error,
              reasons: result.reasons ?? [],
            };
          }
          if ("merged" in result) {
            return { status: "merged", message: "Merged into the base branch." };
          }
          return {
            status: "pending_approval",
            approval_id: result.approval_id,
            reasons: result.reasons,
            message:
              "Auto-merge conditions do not hold — sent to the owner as a tier-4 approval with the diff preview.",
          };
        }),
    });

    tools["git_revert"] = tool({
      description:
        "Undo a merged code run (T5.4). Reverts it on a new revert/* branch (or opens a revert PR on GitHub), " +
        "re-runs the tests, then pushes — the undo itself lands through git_merge like any change. " +
        "Only merged runs can be reverted.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          run_id: { type: "string", description: "The merged run id to undo" },
        },
        required: ["run_id"],
      }),
      execute: async (args) =>
        runBuiltin("git_revert", args, async () => {
          const result = await startRevertRun(args.run_id, identity);
          if ("error" in result) return { status: "error", message: result.error };
          return {
            status: "queued",
            run_id: result.run_id,
            message:
              "Revert started: revert branch → tests → push (or a revert PR on GitHub). " +
              "Use code_status to follow it; land it with git_merge.",
          };
        }),
    });

    tools["release_notes"] = tool({
      description:
        "Plain-language release notes: what merged since the last tag (or the last 30 days), " +
        "with why, risk, PR and who asked (T5.4).",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          since: {
            type: "string",
            description: "Optional ISO date to start from instead of the last tag",
          },
        },
      }),
      execute: async (args) =>
        runBuiltin("release_notes", args, async () => {
          const result = await releaseNotes({ since: args.since });
          if ("error" in result) return { status: "error", message: result.error };
          return {
            status: "ok",
            notes: result.notes,
            count: result.count,
            since_tag: result.since_tag,
          };
        }),
    });

    tools["list_incidents"] = tool({
      description:
        "Platform incidents (errors grouped by fingerprint) with severity, status and occurrence counts. " +
        "Pass incident_id for the full detail: timeline, circuit-breaker state and recent raw events. " +
        "Read-only — acknowledge/resolve/mitigate happen in the console.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          incident_id: { type: "string", description: "Optional incident id for full detail" },
          status: {
            type: "string",
            description: "Filter: open | mitigating | fixing | resolved | closed | all",
          },
        },
      }),
      execute: async (args) =>
        runBuiltin("list_incidents", args, async () => {
          if (args.incident_id) {
            const incident = await getIncident(args.incident_id);
            if (!incident) return { status: "error", message: "unknown incident_id" };
            const logs = await incidentLogs(incident.id, 20);
            const open = await circuitOpen(incident.id);
            return {
              status: "ok",
              incident,
              circuit_open: open,
              recent_events: logs.map((l) => ({
                ts: l.ts,
                level: l.level,
                source: l.source,
                message: l.message,
              })),
            };
          }
          const rows = await listIncidents({
            status: typeof args.status === "string" ? args.status : undefined,
            limit: 20,
          });
          return {
            status: "ok",
            incidents: rows.map((i) => ({
              id: i.id,
              title: i.title,
              severity: i.severity,
              status: i.status,
              source: i.source,
              occurrences: i.occurrences,
              fingerprint: i.fingerprint,
              last_seen_at: i.last_seen_at,
              pr_url: i.pr_url,
              fix_attempts: i.fix_attempts,
            })),
          };
        }),
    });
  }

  tools["onboarding_status"] = tool({
    description:
      "The current user's onboarding checklist and progress. Use it to guide a new team member through " +
      "their starter tasks and to give feedback when one is completed.",
    inputSchema: jsonSchema({ type: "object", properties: {} }),
    execute: async (args) =>
      runBuiltin("onboarding_status", args, async () => {
        const status = await getOnboardingStatus(identity.userId);
        return {
          status: "ok",
          done: status.done,
          total: status.total,
          next: status.next,
          tasks: status.tasks,
        };
      }),
  });

  const servers = await listServers(true);
  const actorPlatformId = await queryOne<{ platform_user_id: string | null }>(
    "SELECT platform_user_id FROM users WHERE id = $1",
    [identity.userId],
  ).then((r) => r?.platform_user_id ?? null);

  for (const server of servers) {
    if (server.status !== "active") continue;
    try {
      const spec = await getServer(server.name);
      if (!spec) continue;
      const runtimeTools = await mcpRuntime.listTools(spec, actorPlatformId);
      for (const [name, def] of Object.entries(runtimeTools)) {
        const registered = server.tools?.find((t) => t.tool_name === name);
        if (registered && !registered.enabled) continue;
        const inferred = inferRisk(name);
        const meta: ToolMeta = {
          server: server.name,
          tool: name,
          description: registered?.description ?? (typeof def.description === "string" ? def.description : null),
          risk_tier: registered?.risk_tier ?? inferred.tier,
          risk_kind: registered?.risk_kind ?? inferred.kind,
          required_role: registered?.required_role ?? inferred.role,
        };
        if (meta.risk_tier >= 5) continue;
        if (!hasRequiredRole(identity, meta.required_role)) continue;

        const inputSchema = (def as { inputSchema?: unknown }).inputSchema;
        tools[`${server.name}_${name}`] = tool({
          description: (meta.description ?? name).slice(0, 1000),
          inputSchema: jsonSchema((inputSchema ?? { type: "object", properties: {} }) as never),
          execute: async (args: Record<string, unknown>) => {
            try {
              return await gatedToolExecute({ identity, threadId, meta, args: args ?? {}, emit });
            } catch (err) {
              const message = `Tool failed: ${String(err).slice(0, 500)}`;
              emit({
                type: "tool_result",
                server: meta.server,
                tool: meta.tool,
                result: message,
                truncated: false,
              });
              return { status: "error", message };
            }
          },
        });
      }
    } catch (err) {
      console.error(`[chat] skipping MCP server ${server.name}:`, String(err).slice(0, 300));
    }
  }
  return tools;
}

export interface ChatTurnParams {
  identity: Identity;
  threadId: string;
  text: string;
}

/**
 * One chat turn: persists the user message, streams the reply (SSE events),
 * runs gated tools, records usage and persists the assistant message.
 */
export async function* runChatTurn(params: ChatTurnParams): AsyncGenerator<SseEvent> {
  const { identity, threadId } = params;
  const thread = await getThread(threadId);
  if (!thread) {
    yield { type: "error", message: "thread_not_found" };
    return;
  }
  authorizeThread(thread, identity);

  const killed = await isKillSwitchOn();
  const userText = scrub(params.text.trim());
  if (!userText) {
    yield { type: "error", message: "empty_message" };
    return;
  }

  await insertMessage(threadId, "user", userText);
  // FR-29: the first message is the first starter task completing itself.
  void completeOnboardingTask(identity.userId, "first_message");

  const queue: SseEvent[] = [];
  const emit = (e: SseEvent) => queue.push(e);
  const drain = (): SseEvent[] => queue.splice(0, queue.length);

  const history = await loadHistory(threadId);

  // System prompt: role prompt per thread kind + memory layers 3–4 (PRD §7).
  let system =
    thread.kind === "overseer"
      ? OVERSEER_SYSTEM_PROMPT
      : CONCIERGE_SYSTEM_PROMPT;
  if (thread.kind === "overseer") {
    system += await overseerDigestSection();
  } else {
    if (thread.summary) {
      system += `\n\n## Earlier context in this thread (summary)\n${thread.summary}`;
    }
    const { memory, knowledge } = await buildContextSections(
      identity.userId,
      userText,
    );
    if (thread.kind === "personal") {
      system += memory;
      system += await onboardingContext(identity.userId, identity.name);
    }
    system += knowledge;
  }
  if (killed) {
    system +=
      "\n\n## Kill switch is ON\nYou are read-only. Do not attempt any changes; explain status only.";
  }

  let tools: ToolSet = {};
  if (!killed) {
    try {
      tools = await buildTools(identity, threadId, emit);
    } catch (err) {
      console.error("[chat] tool build failed:", String(err).slice(0, 300));
    }
  }

  const messages: ModelMessage[] = [
    ...history,
    { role: "user", content: userText },
  ];

  let started: Awaited<ReturnType<typeof startStream>>;
  try {
    started = await startStream("mid", { system, messages, tools });
  } catch (err) {
    yield { type: "error", message: `model_unavailable: ${String(err).slice(0, 300)}` };
    return;
  }

  let assistantText = "";
  const iterator = started.stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const { done, value } = await iterator.next();
      if (done) break;
      for (const e of drain()) yield e;

      const part = value as Record<string, unknown>;
      const type = part.type as string;
      if (type === "text-delta") {
        const delta = String(part.text ?? part.textDelta ?? "");
        if (delta) {
          assistantText += delta;
          yield { type: "delta", text: delta };
        }
      } else if (type === "tool-call") {
        // Emission happens inside the gated execute; here we only archive.
        await insertMessage(
          threadId,
          "tool",
          scrub(
            JSON.stringify({
              tool: String(part.toolName ?? ""),
              input: part.input ?? part.args ?? {},
            }),
          ),
          { toolName: String(part.toolName ?? "tool") },
        );
      } else if (type === "tool-result" || type === "tool-error") {
        const output =
          (part.output as unknown) ??
          (part.result as unknown) ??
          (part.error as unknown) ??
          "";
        await insertMessage(
          threadId,
          "tool",
          scrub(typeof output === "string" ? output : JSON.stringify(output)).slice(0, 50_000),
          { toolName: String(part.toolName ?? "tool") },
        );
      } else if (type === "error") {
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }
    for (const e of drain()) yield e;
  } catch (err) {
    for (const e of drain()) yield e;
    yield { type: "error", message: String(err).slice(0, 500) };
    return;
  }

  // Usage + cost (PRD §6 budget).
  const usage = await started.usage;
  const cost = costUsd(started.model, usage.inputTokens, usage.outputTokens);
  await recordUsage({
    role: started.role,
    provider: started.provider,
    model: started.model,
    category: "chat",
    userId: identity.userId,
    threadId,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: cost,
  });
  yield {
    type: "usage",
    role: started.role,
    model: started.model,
    cost_usd: cost,
    tokens_in: usage.inputTokens,
    tokens_out: usage.outputTokens,
  };

  const finalText = scrub(assistantText) || (killed
    ? "The kill switch is on, so I am read-only right now. Nothing will be changed until it is switched off."
    : "");
  const messageId = await insertMessage(threadId, "assistant", finalText, {
    model: `${started.provider}/${started.model}`,
    tokensIn: usage.inputTokens,
    tokensOut: usage.outputTokens,
    costUsd: cost,
  });
  yield { type: "done", message_id: messageId };

  // Compaction runs after the reply is delivered (PRD §7 threshold trigger).
  try {
    await maybeCompact(threadId);
  } catch (err) {
    console.error("[chat] compaction failed:", String(err).slice(0, 300));
  }
}
