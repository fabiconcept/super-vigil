import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import { closePool, query, queryOne } from "../db.js";
import {
  completeOnboardingTask,
  ensureOnboardingTasks,
  getOnboardingStatus,
  getOnboardingDashboard,
  onboardingContext,
} from "./checklist.js";
import { createReminder } from "../scheduling/reminders.js";
import { generateGuide } from "../mcp/guides.js";
import { listServers } from "../mcp/registry.js";
import { purgeTestUsersById } from "../test-helpers.js";

const RUN = Date.now().toString(36);

dbDescribe("onboarding checklists (FR-29 / T4.2)", () => {
  const created: string[] = [];
  const serverName = `checklist-mcp:${RUN}`;

  const makeUser = async (role: "operator" | "admin", invited: boolean): Promise<string> => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, platform_role, level)
       VALUES ($1, $2, $3, 3)
       RETURNING id`,
      [`checklist-${role}-${invited}-${RUN}-${created.length}`, `Checklist ${role} ${created.length}`, role],
    );
    const userId = rows[0]!.id;
    created.push(userId);
    if (invited) {
      await query(
        `INSERT INTO invites (token_hash, status, name, role, email, expires_at, accepted_at, user_id)
         VALUES ($1, 'accepted', $2, $3, $4, now() + interval '7 days', now(), $5)`,
        [`hash-${userId}`, `Checklist ${role}`, role, `${role}-${RUN}@example.test`, userId],
      );
    }
    return userId;
  };

  beforeAll(() => {
    // fixtures created per-test below
  });

  afterAll(async () => {
    await query(`DELETE FROM mcp_tools WHERE server_name = $1`, [serverName]);
    await query(`DELETE FROM mcp_servers WHERE name = $1`, [serverName]);
    await purgeTestUsersById(created);
    await closePool();
  });

  it("seeds only invited users, role-based (operator=4, admin=5)", async () => {
    const plain = await makeUser("operator", false);
    expect(await ensureOnboardingTasks(plain)).toBe(false);

    const operator = await makeUser("operator", true);
    expect(await ensureOnboardingTasks(operator)).toBe(true);
    const opKeys = (
      await query<{ key: string }>(`SELECT key FROM onboarding_tasks WHERE user_id = $1`, [operator])
    ).rows.map((r) => r.key);
    expect(opKeys.sort()).toEqual([
      "create_reminder",
      "first_message",
      "platform_task",
      "save_memory",
    ]);

    const admin = await makeUser("admin", true);
    expect(await ensureOnboardingTasks(admin)).toBe(true);
    const adminKeys = (
      await query<{ key: string }>(`SELECT key FROM onboarding_tasks WHERE user_id = $1`, [admin])
    ).rows.map((r) => r.key);
    expect(adminKeys.sort()).toEqual([
      "create_reminder",
      "first_message",
      "platform_task",
      "review_approvals",
      "save_memory",
    ]);

    // Re-running is idempotent (rows are insert-or-ignore).
    expect(await ensureOnboardingTasks(operator)).toBe(true);
    const rerunCount = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM onboarding_tasks WHERE user_id = $1`,
      [operator],
    );
    expect(rerunCount.rows[0]!.n).toBe("4");
  });

  it("completion is idempotent, notifies the user, and reports progress", async () => {
    const user = await makeUser("operator", true);
    await ensureOnboardingTasks(user);

    const first = await completeOnboardingTask(user, "first_message");
    expect(first.completed).toBe(true);

    const second = await completeOnboardingTask(user, "first_message");
    expect(second.completed).toBe(false);

    const notif = await queryOne<{ title: string; body: string }>(
      `SELECT title, body FROM notifications
        WHERE user_id = $1 AND kind = 'onboarding'
        ORDER BY created_at DESC LIMIT 1`,
      [user],
    );
    expect(notif?.title).toContain("Say hello");
    expect(notif?.body).toContain("Next up");

    const status = await getOnboardingStatus(user);
    expect(status.done).toBe(1);
    expect(status.total).toBe(4);
    expect(status.next?.key).toBe("create_reminder");
    expect(status.tasks.find((t) => t.key === "first_message")!.status).toBe("done");

    // Unknown key → not completed, no crash.
    expect((await completeOnboardingTask(user, "not_a_task")).completed).toBe(false);
  });

  it("createReminder auto-completes the create_reminder task", async () => {
    const user = await makeUser("operator", true);
    await ensureOnboardingTasks(user);

    const reminder = await createReminder({
      userId: user,
      text: `Checklist reminder ${RUN}`,
      dueAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(reminder.id).toBeTruthy();

    const row = await queryOne<{ status: string }>(
      `SELECT status FROM onboarding_tasks WHERE user_id = $1 AND key = 'create_reminder'`,
      [user],
    );
    expect(row?.status).toBe("done");
  });

  it("prompt context appears while unfinished and vanishes when done", async () => {
    const user = await makeUser("admin", true);
    await ensureOnboardingTasks(user);

    const ctx = await onboardingContext(user, "Ada");
    expect(ctx).toContain("Onboarding agent for Ada");
    expect(ctx).toContain("Say hello in chat");
    expect(ctx).toContain("Review the Approvals inbox");

    for (const key of [
      "first_message",
      "create_reminder",
      "save_memory",
      "platform_task",
      "review_approvals",
    ]) {
      await completeOnboardingTask(user, key);
    }
    expect(await onboardingContext(user, "Ada")).toBe("");
  });

  it("dashboard aggregates invites, members and metrics (FR-30)", async () => {
    const member = await makeUser("operator", true);
    await ensureOnboardingTasks(member);
    await completeOnboardingTask(member, "first_message");
    await completeOnboardingTask(member, "save_memory");

    const dash = await getOnboardingDashboard();
    expect(dash.metrics.invited).toBeGreaterThanOrEqual(3);
    expect(dash.metrics.accepted).toBeGreaterThanOrEqual(3);
    const row = dash.members.find((m) => m.user_id === member);
    expect(row).toBeTruthy();
    expect(row!.done).toBe(2);
    expect(row!.total).toBe(4);
    expect(dash.invites.some((i) => i.user_id === member && i.status === "accepted")).toBe(true);
  });

  it("generates a deterministic guide with real tool names (T4.3)", async () => {
    await query(
      `INSERT INTO mcp_servers (name, display_name, description, status, transport)
       VALUES ($1, 'Checklist MCP', 'Test server.', 'active', 'stdio')
       ON CONFLICT (name) DO NOTHING`,
      [serverName],
    );
    await query(
      `INSERT INTO mcp_tools (server_name, tool_name, description, risk_tier, risk_kind, required_role)
       VALUES ($1, 'fetch_widget', 'Fetches a widget.', 1, 'read', 'operator'),
              ($1, 'send_widget', 'Sends a widget.', 3, 'write', 'admin')`,
      [serverName],
    );

    const result = await generateGuide(serverName);
    expect(result).not.toBeNull();
    expect(result!.source).toBe("template"); // no model keys under test
    expect(result!.guide).toContain("fetch_widget");
    expect(result!.guide).toContain("send_widget");
    expect(result!.guide).toContain("Checklist MCP");

    const servers = await listServers();
    const found = servers.find((s) => s.name === serverName);
    expect(found?.usage_guide).toContain("fetch_widget");
    expect(found?.guide_generated_at).toBeTruthy();

    // Unknown server is a clean null, not a crash.
    expect(await generateGuide(`nope:${RUN}`)).toBeNull();
  });
});
