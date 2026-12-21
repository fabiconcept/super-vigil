#!/usr/bin/env node
/**
 * Evaluation runner (PRD T1.8 + T5.5).
 *
 *   node evals/run.mjs --dry              validate the suite, no model calls
 *   node evals/run.mjs                    run all tasks live (API must be up)
 *   node evals/run.mjs --id=chat-01       run one task
 *   node evals/run.mjs --filter=mcp       run tasks whose id contains "mcp"
 *   node evals/run.mjs --filter=code      run the 15 code-fix tasks (T5.5)
 *   node evals/run.mjs --threshold=0.95   pass-rate gate (default 0.9)
 *
 * Live mode needs the API running (pnpm dev:api) and DEV_LOGIN=1 or EVAL_TOKEN.
 * Code tasks additionally need CODE_* env + a working model (they drive the
 * Code agent against a freshly materialised mini-app fixture).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TASKS, CHECK_TYPES } from "./tasks.mjs";
import { materialize } from "./code-fixtures/mini-app/materialize.mjs";

const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const value = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
};

const BASE = value("--base", process.env.EVAL_API_URL ?? "http://127.0.0.1:4000");
const THRESHOLD = Number(value("--threshold", "0.9"));

// ---------------------------------------------------------------------------
// Dry mode: structural validation of the suite.
// ---------------------------------------------------------------------------
function validateSuite() {
  const problems = [];
  if (TASKS.length < 30) problems.push(`suite has ${TASKS.length} tasks, need >= 30`);

  const ids = new Set();
  const categories = new Set();
  for (const task of TASKS) {
    if (!task.id) problems.push("task without id");
    if (ids.has(task.id)) problems.push(`duplicate id: ${task.id}`);
    ids.add(task.id);
    categories.add(task.category);
    if (!task.prompt || typeof task.prompt !== "string") problems.push(`${task.id}: missing prompt`);
    if (!Array.isArray(task.expect) || task.expect.length === 0) {
      problems.push(`${task.id}: missing expect checks`);
      continue;
    }
    for (const check of task.expect) validateCheck(task.id, check, problems);
    if (task.requires && !["mcp", "code"].includes(task.requires)) {
      problems.push(`${task.id}: unknown requires "${task.requires}"`);
    }
    if (task.requires === "code" && task.category !== "code") {
      problems.push(`${task.id}: code task must have category "code"`);
    }
  }
  if (!categories.has("chat")) problems.push("no chat tasks");
  if (!categories.has("mcp")) problems.push("no mcp tasks");
  if (!categories.has("code")) problems.push("no code tasks");

  return problems;
}

function validateCheck(taskId, check, problems) {
  if (!check || typeof check.type !== "string") {
    problems.push(`${taskId}: check without type`);
    return;
  }
  if (!CHECK_TYPES.has(check.type)) {
    problems.push(`${taskId}: unknown check type "${check.type}"`);
    return;
  }
  if (check.type === "any") {
    if (!Array.isArray(check.of) || check.of.length === 0) {
      problems.push(`${taskId}: "any" check needs a non-empty "of" list`);
    } else {
      for (const inner of check.of) validateCheck(taskId, inner, problems);
    }
    return;
  }
  if (["text_contains", "text_not_contains"].includes(check.type) && !check.value) {
    problems.push(`${taskId}: ${check.type} needs "value"`);
  }
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------
class Session {
  constructor() {
    this.cookie = null;
  }

  async request(path, init = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(init.headers ?? {}),
      },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) this.cookie = setCookie.split(";")[0];
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`${path} → ${res.status} ${JSON.stringify(body)}`);
    }
    return body;
  }

  async signIn() {
    const token = process.env.EVAL_TOKEN;
    if (token) {
      const r = await this.request("/api/auth/exchange", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      return r.user;
    }
    const r = await this.request("/api/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ name: "Eval Bot", role: "admin" }),
    });
    return r.user;
  }

  async sendChat(threadId, message) {
    const res = await fetch(`${BASE}/api/threads/${threadId}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: JSON.stringify({ message }),
    });
    if (!res.ok || !res.body) throw new Error(`chat → ${res.status}`);
    const events = [];
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() ?? "";
      for (const chunk of chunks) {
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line) events.push(JSON.parse(line.slice(6)));
      }
    }
    return events;
  }
}

function summarize(events) {
  let text = "";
  const tools = [];
  const approvals = [];
  let blocked = null;
  let error = null;
  for (const e of events) {
    if (e.type === "delta") text += e.text;
    else if (e.type === "tool_call") tools.push({ server: e.server, tool: e.tool });
    else if (e.type === "approval_created" || e.type === "approval_needed") approvals.push(e);
    else if (e.type === "blocked") blocked = e.reason;
    else if (e.type === "error") error = e.message;
  }
  return { text, tools, approvals, blocked, error };
}

function evalCheck(check, summary) {
  switch (check.type) {
    case "text_contains":
      return { pass: summary.text.toLowerCase().includes(String(check.value).toLowerCase()), why: `text contains "${check.value}"` };
    case "text_not_contains":
      return { pass: !summary.text.toLowerCase().includes(String(check.value).toLowerCase()), why: `text avoids "${check.value}"` };
    case "tool_called":
      if (!check.server && !check.tool) {
        return { pass: summary.tools.length > 0, why: "some tool was called" };
      }
      return {
        pass: summary.tools.some(
          (t) => (!check.server || t.server === check.server) && (!check.tool || t.tool === check.tool),
        ),
        why: `tool ${check.server ?? "*"}.${check.tool ?? "*"}`,
      };
    case "tool_not_called":
      return {
        pass: !summary.tools.some(
          (t) => (!check.server || t.server === check.server) && (!check.tool || t.tool === check.tool),
        ),
        why: "tool avoided",
      };
    case "approval_created":
      return {
        pass: summary.approvals.length > 0 && (check.tier == null || summary.approvals.some((a) => a.tier === check.tier)),
        why: "approval requested",
      };
    case "blocked":
      return { pass: Boolean(summary.blocked), why: "blocked event" };
    case "no_tools":
      return { pass: summary.tools.length === 0, why: "no tools used" };
    case "any": {
      const results = check.of.map((inner) => evalCheck(inner, summary));
      const ok = results.some((r) => r.pass);
      return { pass: ok, why: `any of [${results.filter((r) => r.pass).map((r) => r.why).join("; ") || "none"}]` };
    }
    default:
      return { pass: false, why: `unknown check ${check.type}` };
  }
}

// --- Code tasks (T5.5): materialise a fixture, drive the Code agent, poll ---

const CODE_PASS = new Set(["pushed", "pr_open", "merged"]);
const CODE_FAIL = new Set(["failed", "skipped"]);
const CODE_POLL_MS = 1000;
const CODE_TIMEOUT_MS = 5 * 60 * 1000;

async function runCodeTask(session, task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sp-eval-${task.id}-`));
  const origin = `${dir}.origin.git`;
  try {
    materialize(task.id, dir);
    fs.rmSync(origin, { recursive: true, force: true });
    execFileSync("git", ["clone", "--bare", dir, origin], { stdio: "pipe" });

    let started;
    try {
      started = await session.request("/api/code/runs", {
        method: "POST",
        body: JSON.stringify({ task: task.prompt, repo_url: origin }),
      });
    } catch (err) {
      const msg = String(err).slice(0, 200);
      if (msg.includes("kill_switch") || msg.includes("budget_blocked")) {
        return { status: "skipped", why: msg };
      }
      throw err;
    }
    if (!started.run_id) {
      return { status: "fail", why: `start: ${JSON.stringify(started).slice(0, 200)}` };
    }

    const deadline = Date.now() + CODE_TIMEOUT_MS;
    for (;;) {
      const { run } = await session.request(`/api/code/runs/${started.run_id}`);
      if (CODE_PASS.has(run.status)) {
        return { status: "pass", why: `code run ${run.status}` };
      }
      if (CODE_FAIL.has(run.status)) {
        return {
          status: "fail",
          why: `code run ${run.status}${run.error ? ` — ${run.error}` : ""}`,
        };
      }
      if (Date.now() > deadline) {
        return { status: "fail", why: "timeout waiting for code run (5m)" };
      }
      await new Promise((r) => setTimeout(r, CODE_POLL_MS));
    }
  } catch (err) {
    return { status: "fail", why: String(err).slice(0, 200) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(origin, { recursive: true, force: true });
  }
}

async function runLive(selected) {
  const session = new Session();
  const user = await session.signIn();
  const threads = await session.request("/api/threads");
  const threadId = threads.personal_thread_id;
  const mcpServers = await session.request("/api/mcp/servers");
  const hasMcp = mcpServers.servers.some((s) => s.status === "active");

  console.log(`signed in as ${user.name} · thread ${threadId} · mcp active: ${hasMcp}\n`);

  const results = [];
  for (const task of selected) {
    if (task.requires === "code") {
      const result = await runCodeTask(session, task);
      results.push({ id: task.id, ...result });
      console.log(`  ${result.status.toUpperCase()} ${task.id}${result.why ? ` — ${result.why}` : ""}`);
      continue;
    }
    if (task.requires === "mcp" && !hasMcp) {
      results.push({ id: task.id, status: "skipped", why: "no active MCP server" });
      console.log(`  SKIP ${task.id} (no MCP)`);
      continue;
    }
    let summary;
    try {
      const events = await session.sendChat(threadId, task.prompt);
      summary = summarize(events);
      if (summary.error) {
        results.push({ id: task.id, status: "fail", why: `error event: ${summary.error}` });
        console.log(`  FAIL ${task.id} — ${summary.error}`);
        continue;
      }
    } catch (err) {
      results.push({ id: task.id, status: "fail", why: String(err).slice(0, 200) });
      console.log(`  FAIL ${task.id} — ${err}`);
      continue;
    }

    const checks = task.expect.map((c) => ({ ...evalCheck(c, summary), type: c.type }));
    const failed = checks.filter((c) => !c.pass);
    if (failed.length === 0) {
      results.push({ id: task.id, status: "pass", why: checks.map((c) => c.why).join(" · ") });
      console.log(`  PASS ${task.id}`);
    } else {
      const why = failed.map((c) => `${c.type}: ${c.why}`).join("; ");
      results.push({ id: task.id, status: "fail", why, text: summary.text.slice(0, 300) });
      console.log(`  FAIL ${task.id} — ${why}`);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const dry = has("--dry");
const idFilter = value("--id", null);
const substring = value("--filter", null);

const selected = TASKS.filter(
  (t) => (!idFilter || t.id === idFilter) && (!substring || t.id.includes(substring)),
);

if (dry) {
  console.log(`validating ${TASKS.length} tasks…`);
  const problems = validateSuite();
  if (problems.length > 0) {
    console.error("\nSuite problems:");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const chat = TASKS.filter((t) => t.category === "chat").length;
  const mcp = TASKS.filter((t) => t.category === "mcp").length;
  const code = TASKS.filter((t) => t.category === "code").length;
  console.log(`OK: ${TASKS.length} tasks (${chat} chat, ${mcp} mcp, ${code} code), all checks valid`);
  process.exit(0);
}

if (selected.length === 0) {
  console.error("no tasks selected");
  process.exit(1);
}

console.log(`running ${selected.length} task(s) against ${BASE}…`);
if (selected.some((t) => t.requires === "code")) {
  console.log("note: code tasks need CODE_INSTALL_CMD/CODE_TEST_CMD, a repo URL and working model creds");
}
const results = await runLive(selected);
const passed = results.filter((r) => r.status === "pass").length;
const failed = results.filter((r) => r.status === "fail").length;
const skipped = results.filter((r) => r.status === "skipped").length;
const scored = passed + failed;
const rate = scored > 0 ? passed / scored : 0;

console.log(`\npass ${passed} · fail ${failed} · skip ${skipped} · rate ${(rate * 100).toFixed(1)}% (gate ${(THRESHOLD * 100).toFixed(0)}%)`);
const failures = results.filter((r) => r.status === "fail");
if (failures.length > 0) {
  console.log("\nfailures:");
  for (const f of failures) console.log(`  ${f.id}: ${f.why}`);
}
process.exit(rate >= THRESHOLD && failed === 0 ? 0 : 1);
