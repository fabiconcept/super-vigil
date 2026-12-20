import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { closePool, query, queryOne } from "../db.js";
import { decideApproval, getApproval } from "../approvals/engine.js";
import { handleInviteMember } from "./onboarding.js";
import { revokeInvite } from "../onboarding/invites.js";
import type { Identity } from "@ai/shared";

const RUN = Date.now().toString(36);

interface Session {
  cookie: string;
  userId: string;
}

dbDescribe("Phase 4 invites (FR-28 / T4.1)", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  let owner: Session;
  let operator: Session;
  const ownerIdentity: Identity = {
    userId: "",
    name: `P4Owner${RUN}`,
    platformRole: "admin",
    isOwner: true,
    level: 1,
  };
  const operatorIdentity: Identity = {
    userId: "",
    name: `P4Operator${RUN}`,
    platformRole: "operator",
    isOwner: false,
    level: 3,
  };

  const login = async (name: string, role: "operator" | "admin"): Promise<Session> => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { name, role },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === "ai_session");
    expect(cookie).toBeTruthy();
    const cookieHeader = `ai_session=${cookie!.value}`;
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieHeader },
    });
    const userId = (me.json() as { user: { userId: string } }).user.userId;
    created.push(userId);
    return { cookie: cookieHeader, userId };
  };

  /** The raw token only exists inside the emailed delivery body (by design). */
  const tokenFromDelivery = async (userId: string): Promise<string> => {
    const row = await queryOne<{ body: string }>(
      `SELECT body FROM deliveries
        WHERE kind = 'invite' AND user_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    expect(row).toBeTruthy();
    const match = row!.body.match(/\/invite\?token=([A-Za-z0-9_-]+)/);
    expect(match).toBeTruthy();
    return match![1]!;
  };

  beforeAll(async () => {
    app = await buildApp();
    owner = await login(`P4Owner${RUN}`, "admin");
    operator = await login(`P4Operator${RUN}`, "operator");
    ownerIdentity.userId = owner.userId;
    operatorIdentity.userId = operator.userId;
    await query(`UPDATE users SET is_owner = TRUE WHERE id = $1`, [owner.userId]);
  });

  afterAll(async () => {
    await app?.close();
    const { purgeTestUsersById } = await import("../test-helpers.js");
    await purgeTestUsersById(created);
    await closePool();
  });

  it("blocks operators from preparing invites", async () => {
    const result = await handleInviteMember(operatorIdentity, {
      name: "Mallory",
      email: "m@example.test",
      role: "operator",
    });
    expect(result).toEqual({ error: "admins_only" });
  });

  it("requires a valid email and role", async () => {
    expect(
      await handleInviteMember(ownerIdentity, { name: "X", email: "nope", role: "operator" }),
    ).toEqual({ error: "valid_email_required" });
    expect(
      await handleInviteMember(ownerIdentity, { name: "X", email: "x@example.test", role: "boss" }),
    ).toEqual({ error: "role_must_be_admin_or_operator" });
  });

  let approvalId: string;
  let inviteId: string;

  it("prepares a tier-3 approval with no token material anywhere", async () => {
    const result = await handleInviteMember(ownerIdentity, {
      name: `Sarah ${RUN}`,
      email: `sarah-${RUN}@example.test`,
      role: "operator",
      level: 3,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    approvalId = result.approval.id;
    inviteId = result.invite_id;

    const approval = await getApproval(approvalId, ownerIdentity);
    expect(approval?.tier).toBe(3);
    expect(approval?.action_type).toBe("user.invite");
    expect(approval?.status).toBe("pending");
    expect(approval?.result ?? null).toBeNull();
    expect(approval?.preview_body).toContain("token never appears");

    const invite = await queryOne<{ status: string; token_hash: string | null }>(
      "SELECT status, token_hash FROM invites WHERE id = $1",
      [inviteId],
    );
    expect(invite?.status).toBe("pending");
    expect(invite?.token_hash).toBeNull();

    // Neither the approval payload nor the preview leaks a token-shaped value.
    const full = await queryOne<{ payload: unknown }>(
      "SELECT payload FROM approvals WHERE id = $1",
      [approvalId],
    );
    expect(JSON.stringify(full?.payload ?? {})).not.toMatch(/token_hash|"[A-Za-z0-9_-]{40,}"/);
  });

  it("owner self-approval executes: account, one-time link emailed, result tokenless", async () => {
    const decided = await decideApproval(approvalId, ownerIdentity, "approved");
    expect(decided.error).toBeUndefined();

    const approval = await getApproval(approvalId, ownerIdentity);
    expect(approval?.status).toBe("executed");
    const result = approval?.result as Record<string, unknown>;
    expect(result.invite_id).toBe(inviteId);
    expect(result.email_sent).toBe(true);
    expect(result.platform_account).toBe("local_only"); // no PLATFORM_ADMIN_TOKEN in tests
    // The stored result must never carry token material.
    expect(Object.keys(result)).not.toContain("token");
    expect(Object.keys(result)).not.toContain("token_hash");
    expect(JSON.stringify(result)).not.toMatch(/[A-Za-z0-9_-]{40,}/);

    const invite = await queryOne<{
      status: string;
      token_hash: string;
      expires_at: Date;
      platform_user_id: string;
      user_id: string;
    }>("SELECT status, token_hash, expires_at, platform_user_id, user_id FROM invites WHERE id = $1", [
      inviteId,
    ]);
    expect(invite?.status).toBe("invited");
    expect(invite?.token_hash.length).toBeGreaterThanOrEqual(43);
    expect(new Date(invite!.expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(invite?.platform_user_id).toBe(`invite:${inviteId}`);

    // Local mirror account exists with the chosen role and level.
    const user = await queryOne<{ platform_role: string; level: number; name: string }>(
      "SELECT platform_role, level, name FROM users WHERE id = $1",
      [invite!.user_id],
    );
    expect(user?.platform_role).toBe("operator");
    expect(user?.level).toBe(3);

    // The link went out as an email delivery (never through the model).
    const delivery = await queryOne<{ kind: string; status: string }>(
      `SELECT kind, status FROM deliveries WHERE user_id = $1 AND kind = 'invite'`,
      [invite!.user_id],
    );
    expect(delivery?.kind).toBe("invite");
  });

  it("accepts the one-time link exactly once", async () => {
    const invite = await queryOne<{ user_id: string }>(
      "SELECT user_id FROM invites WHERE id = $1",
      [inviteId],
    );
    const raw = await tokenFromDelivery(invite!.user_id);

    // Wrong token → 401.
    const wrong = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: "definitely-not-a-real-token" },
    });
    expect(wrong.statusCode).toBe(401);

    // The real link signs the member in and seeds their checklist (FR-29).
    const ok = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: raw },
    });
    expect(ok.statusCode).toBe(200);
    const session = ok.cookies.find((c) => c.name === "ai_session");
    expect(session).toBeTruthy();
    const user = (ok.json() as { user: { name: string; platformRole: string } }).user;
    expect(user.name).toBe(`Sarah ${RUN}`);
    expect(user.platformRole).toBe("operator");

    const tasks = await query<{ key: string }>(
      "SELECT key FROM onboarding_tasks WHERE user_id = $1",
      [invite!.user_id],
    );
    expect(tasks.rows.map((t) => t.key).sort()).toEqual([
      "create_reminder",
      "first_message",
      "platform_task",
      "save_memory",
    ]);

    // Reuse of the same link fails.
    const reuse = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: raw },
    });
    expect(reuse.statusCode).toBe(409);
    expect((reuse.json() as { error: string }).error).toBe("invite_already_used");
  });

  it("rejects expired and revoked invites", async () => {
    // Expired.
    const expired = await handleInviteMember(ownerIdentity, {
      name: `Old ${RUN}`,
      email: `old-${RUN}@example.test`,
      role: "operator",
    });
    if ("error" in expired) throw new Error(expired.error);
    await decideApproval(expired.approval.id, ownerIdentity, "approved");
    const expiredInvite = await queryOne<{ user_id: string }>(
      "SELECT user_id FROM invites WHERE id = $1",
      [expired.invite_id],
    );
    const expiredToken = await tokenFromDelivery(expiredInvite!.user_id);
    await query(`UPDATE invites SET expires_at = now() - interval '1 hour' WHERE id = $1`, [
      expired.invite_id,
    ]);
    const resExpired = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: expiredToken },
    });
    expect(resExpired.statusCode).toBe(409);
    expect((resExpired.json() as { error: string }).error).toBe("invite_expired");

    // Revoked.
    const revoked = await handleInviteMember(ownerIdentity, {
      name: ` Gone ${RUN}`,
      email: `gone-${RUN}@example.test`,
      role: "admin",
    });
    if ("error" in revoked) throw new Error(revoked.error);
    await decideApproval(revoked.approval.id, ownerIdentity, "approved");
    const revokedInvite = await queryOne<{ user_id: string }>(
      "SELECT user_id FROM invites WHERE id = $1",
      [revoked.invite_id],
    );
    const revokedToken = await tokenFromDelivery(revokedInvite!.user_id);
    expect((await revokeInvite(revoked.invite_id)).ok).toBe(true);
    const resRevoked = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: revokedToken },
    });
    expect(resRevoked.statusCode).toBe(409);
    expect((resRevoked.json() as { error: string }).error).toBe("invite_revoked");
  });

  it("a rejected approval never becomes an invite", async () => {
    const prepared = await handleInviteMember(ownerIdentity, {
      name: `Nope ${RUN}`,
      email: `nope-${RUN}@example.test`,
      role: "operator",
    });
    if ("error" in prepared) throw new Error(prepared.error);
    const decided = await decideApproval(prepared.approval.id, ownerIdentity, "rejected", "not now");
    expect(decided.error).toBeUndefined();
    const invite = await queryOne<{ status: string }>(
      "SELECT status FROM invites WHERE id = $1",
      [prepared.invite_id],
    );
    expect(invite?.status).toBe("revoked");
    const user = await queryOne(
      "SELECT id FROM invites WHERE id = $1 AND user_id IS NOT NULL",
      [prepared.invite_id],
    );
    expect(user).toBeNull();
  });

  it("dashboard is admin-only and shows invite progress (FR-30)", async () => {
    const denied = await app.inject({
      method: "GET",
      url: "/api/onboarding/dashboard",
      headers: { cookie: operator.cookie },
    });
    expect(denied.statusCode).toBe(403);

    const ok = await app.inject({
      method: "GET",
      url: "/api/onboarding/dashboard",
      headers: { cookie: owner.cookie },
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as {
      invites: Array<{ name: string; status: string }>;
      members: Array<{ name: string; total: number }>;
      metrics: { invited: number; accepted: number; avg_minutes_to_first_task: number | null };
    };
    expect(body.metrics.invited).toBeGreaterThanOrEqual(3);
    expect(body.metrics.accepted).toBeGreaterThanOrEqual(1);
    expect(body.invites.some((i) => i.name === `Sarah ${RUN}` && i.status === "accepted")).toBe(true);
    expect(body.members.some((m) => m.name === `Sarah ${RUN}` && m.total === 4)).toBe(true);
  });

  it("the invited member sees their own checklist and can complete tasks", async () => {
    const invite = await queryOne<{ user_id: string }>(
      "SELECT user_id FROM invites WHERE id = $1",
      [inviteId],
    );
    const raw = await tokenFromDelivery(invite!.user_id);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/invite/accept",
      payload: { token: raw },
    });
    // Already used earlier in this suite — sign in via a fresh session instead.
    expect(res.statusCode).toBe(409);

    // Direct session for the invited user.
    const { issueSession } = await import("../auth.js");
    const cookie = `ai_session=${await issueSession(invite!.user_id)}`;

    const me = await app.inject({
      method: "GET",
      url: "/api/onboarding/me",
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    const status = me.json() as { total: number; done: number; tasks: Array<{ key: string }> };
    expect(status.total).toBe(4);
    expect(status.done).toBe(0);

    const complete = await app.inject({
      method: "POST",
      url: "/api/onboarding/tasks/first_message/complete",
      headers: { cookie },
      payload: {},
    });
    expect(complete.statusCode).toBe(200);
    expect((complete.json() as { done: number }).done).toBe(1);

    // A feedback notification was sent naming the next task (FR-29).
    const notif = await queryOne<{ title: string; body: string }>(
      `SELECT title, body FROM notifications
        WHERE user_id = $1 AND kind = 'onboarding'
        ORDER BY created_at DESC LIMIT 1`,
      [invite!.user_id],
    );
    expect(notif?.title).toContain("Say hello in chat");
    expect(notif?.body ?? "").toContain("Next up");
  });

  it("MCP guide generation is admin-only and stores a team-visible guide (T4.3)", async () => {
    await query(
      `INSERT INTO mcp_servers (name, display_name, description, status, transport)
       VALUES ($1, 'Test Guide MCP', 'A test connection.', 'active', 'stdio')
       ON CONFLICT (name) DO NOTHING`,
      [`guide-mcp:${RUN}`],
    );
    await query(
      `INSERT INTO mcp_tools (server_name, tool_name, description, risk_tier, risk_kind, required_role)
       VALUES ($1, 'lookup_thing', 'Looks a thing up.', 0, 'read', 'operator')`,
      [`guide-mcp:${RUN}`],
    );

    const denied = await app.inject({
      method: "POST",
      url: `/api/mcp/servers/guide-mcp:${RUN}/guide`,
      headers: { cookie: operator.cookie },
    });
    expect(denied.statusCode).toBe(403);

    const ok = await app.inject({
      method: "POST",
      url: `/api/mcp/servers/guide-mcp:${RUN}/guide`,
      headers: { cookie: owner.cookie },
    });
    expect(ok.statusCode).toBe(200);
    const generated = ok.json() as { guide: string; source: string };
    expect(generated.guide).toContain("lookup_thing");
    expect(generated.source).toBe("template"); // no model keys in tests

    // Visible to everyone through the servers list.
    const list = await app.inject({
      method: "GET",
      url: "/api/mcp/servers",
      headers: { cookie: operator.cookie },
    });
    const servers = (list.json() as { servers: Array<{ name: string; usage_guide?: string | null }> }).servers;
    const found = servers.find((s) => s.name === `guide-mcp:${RUN}`);
    expect(found?.usage_guide).toContain("lookup_thing");

    await query(`DELETE FROM mcp_tools WHERE server_name = $1`, [`guide-mcp:${RUN}`]);
    await query(`DELETE FROM mcp_servers WHERE name = $1`, [`guide-mcp:${RUN}`]);
  });
});
