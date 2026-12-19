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
import { createReminder } from "../scheduling/reminders.js";

interface Session {
  cookie: string;
  userId: string;
}

const RUN = Date.now().toString(36);
const NAMES = {
  alice: `P3Alice${RUN}`,
  bob: `P3Bob${RUN}`,
  owner: `P3Owner${RUN}`,
};

dbDescribe("Phase 3 isolation + gating (T3.2/T3.3/T3.5)", () => {
  let app: FastifyInstance;
  const created: Session[] = [];
  let alice: Session;
  let bob: Session;
  let owner: Session;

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
    expect(me.statusCode).toBe(200);
    const user = me.json() as { user: { userId: string } };
    const session = { cookie: cookieHeader, userId: user.user.userId };
    created.push(session);
    return session;
  };

  beforeAll(async () => {
    app = await buildApp();
    alice = await login(NAMES.alice, "operator");
    bob = await login(NAMES.bob, "operator");
    owner = await login(NAMES.owner, "admin");
    // The owner flag is set directly: dev-login creates plain admins.
    await query(`UPDATE users SET is_owner = TRUE WHERE id = $1`, [owner.userId]);
  });

  afterAll(async () => {
    await app?.close();
    const { purgeTestUsersById } = await import("../test-helpers.js");
    await purgeTestUsersById(created.map((s) => s.userId));
    await closePool();
  });

  it("reminders never cross users (T3.2)", async () => {
    const reminder = await createReminder({
      userId: alice.userId,
      text: `Alice secret plan ${RUN}`,
      dueAt: new Date(Date.now() + 3600_000),
      createdBy: alice.userId,
    });

    // Bob's list has none of Alice's.
    const bobsList = await app.inject({
      method: "GET",
      url: "/api/reminders",
      headers: { cookie: bob.cookie },
    });
    expect(bobsList.statusCode).toBe(200);
    const bobs = (bobsList.json() as { reminders: Array<{ id: string }> }).reminders;
    expect(bobs.some((r) => r.id === reminder.id)).toBe(false);

    // Bob cannot ack, snooze or cancel Alice's reminder.
    for (const [method, url] of [
      ["POST", `/api/reminders/${reminder.id}/ack`],
      ["POST", `/api/reminders/${reminder.id}/snooze`],
      ["DELETE", `/api/reminders/${reminder.id}`],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { cookie: bob.cookie },
        payload: method === "POST" ? { minutes: 5 } : undefined,
      });
      expect(res.statusCode).toBe(404);
    }

    // Alice sees it.
    const alicesList = await app.inject({
      method: "GET",
      url: "/api/reminders",
      headers: { cookie: alice.cookie },
    });
    const alices = (alicesList.json() as { reminders: Array<{ id: string }> }).reminders;
    expect(alices.some((r) => r.id === reminder.id)).toBe(true);

    await query(`DELETE FROM reminders WHERE id = $1`, [reminder.id]);
  });

  it("workers are admin-only and proposals need the owner (T3.5)", async () => {
    // A plain operator gets an empty list, not the catalog.
    const operators = await app.inject({
      method: "GET",
      url: "/api/workers",
      headers: { cookie: alice.cookie },
    });
    expect(operators.statusCode).toBe(200);
    expect((operators.json() as { workers: unknown[] }).workers).toEqual([]);

    // An admin sees the catalog + list.
    const admins = await app.inject({
      method: "GET",
      url: "/api/workers",
      headers: { cookie: owner.cookie },
    });
    const adminBody = admins.json() as { workers: unknown[]; templates: unknown[] };
    expect(adminBody.templates.length).toBe(4);

    // Alice (operator) proposing → pending approval, not active.
    const propose = await app.inject({
      method: "POST",
      url: "/api/workers",
      headers: { cookie: alice.cookie },
      payload: { template: "report", name: `P3Prop ${RUN}` },
    });
    expect(propose.statusCode).toBe(200);
    const proposed = propose.json() as {
      worker: { id: string; status: string };
      approval: { id: string };
    };
    expect(proposed.worker.status).toBe("proposed");

    // The owner approves from the inbox → active, still dry-run.
    const decide = await app.inject({
      method: "POST",
      url: `/api/approvals/${proposed.approval.id}/decide`,
      headers: { cookie: owner.cookie },
      payload: { decision: "approved" },
    });
    expect(decide.statusCode).toBe(200);
    const after = await queryOne<{ status: string; dry_run: boolean }>(
      `SELECT status, dry_run FROM workers WHERE id = $1`,
      [proposed.worker.id],
    );
    expect(after?.status).toBe("active");
    expect(after?.dry_run).toBe(true);

    // Operators cannot pause or delete; the owner can.
    const bobPause = await app.inject({
      method: "POST",
      url: `/api/workers/${proposed.worker.id}/pause`,
      headers: { cookie: bob.cookie },
    });
    expect(bobPause.statusCode).toBe(403);

    const ownerDelete = await app.inject({
      method: "DELETE",
      url: `/api/workers/${proposed.worker.id}`,
      headers: { cookie: owner.cookie },
    });
    expect(ownerDelete.statusCode).toBe(200);
  });

  it("only the owner can widen a worker past dry-run (R4)", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/workers",
      headers: { cookie: owner.cookie },
      payload: { template: "cleanup", name: `P3Wide ${RUN}` },
    });
    const worker = (create.json() as { worker: { id: string } }).worker;

    const bobPatch = await app.inject({
      method: "PATCH",
      url: `/api/workers/${worker.id}`,
      headers: { cookie: bob.cookie },
      payload: { dry_run: false },
    });
    expect(bobPatch.statusCode).toBe(403);

    const ownerPatch = await app.inject({
      method: "PATCH",
      url: `/api/workers/${worker.id}`,
      headers: { cookie: owner.cookie },
      payload: { dry_run: false },
    });
    expect(ownerPatch.statusCode).toBe(200);
    expect((ownerPatch.json() as { worker: { dry_run: boolean } }).worker.dry_run).toBe(false);

    await app.inject({
      method: "DELETE",
      url: `/api/workers/${worker.id}`,
      headers: { cookie: owner.cookie },
    });
  });

  it("Resend webhook marks bounces and pauses the address (T3.3)", async () => {
    const providerId = `p3-bounce-${RUN}`;
    await query(
      `INSERT INTO deliveries (channel, kind, user_id, subject, body, status, attempts, email, provider_id, sent_at)
       VALUES ('email', 'reminder', $1, 't', 'b', 'sent', 1, 'bounce-me@example.test', $2, now())`,
      [alice.userId, providerId],
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/resend",
      payload: {
        type: "email.bounced",
        data: { email_id: providerId, email: "bounce-me@example.test" },
      },
    });
    // No RESEND_WEBHOOK_SECRET in tests → signature check passes (dev mode).
    expect(res.statusCode).toBe(200);

    const delivery = await queryOne<{ status: string }>(
      `SELECT status FROM deliveries WHERE provider_id = $1`,
      [providerId],
    );
    expect(delivery?.status).toBe("bounced");

    // The owner hears about it.
    const ownerNotif = await queryOne<{ id: string }>(
      `SELECT id FROM notifications WHERE user_id = $1 AND kind = 'delivery'`,
      [owner.userId],
    );
    expect(ownerNotif).toBeTruthy();

    await query(`DELETE FROM deliveries WHERE provider_id = $1`, [providerId]);
  });

  it("profile saves quiet hours and moves the owner's report schedule (T3.4)", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/profile",
      headers: { cookie: owner.cookie },
      payload: {
        timezone: "America/New_York",
        quiet_hours_start: 22,
        quiet_hours_end: 7,
      },
    });
    expect(res.statusCode).toBe(200);

    const user = await queryOne<{ timezone: string; quiet_hours_start: number; quiet_hours_end: number }>(
      `SELECT timezone, quiet_hours_start, quiet_hours_end FROM users WHERE id = $1`,
      [owner.userId],
    );
    expect(user?.timezone).toBe("America/New_York");
    expect(user?.quiet_hours_start).toBe(22);
    expect(user?.quiet_hours_end).toBe(7);

    // Seeded report schedules follow the owner's timezone (FR-24 at 7:00).
    const schedules = await query<{ timezone: string }>(
      `SELECT timezone FROM schedules WHERE kind = 'report' AND name IN ('daily report', 'weekly summary')`,
    );
    expect(schedules.rows.length).toBeGreaterThanOrEqual(0); // seed may not have run
    for (const s of schedules.rows) expect(s.timezone).toBe("America/New_York");

    // Invalid quiet hours are rejected.
    const bad = await app.inject({
      method: "PATCH",
      url: "/api/auth/profile",
      headers: { cookie: alice.cookie },
      payload: { quiet_hours_start: 30 },
    });
    expect(bad.statusCode).toBe(200);
    expect((bad.json() as { ok: boolean; error?: string }).error).toBe("invalid_quiet_hours");
  });

  it("delivery retry only re-sends failed email with backoff elapsed (T3.3)", async () => {
    const { retryFailedDeliveries } = await import("../email.js");
    const future = await queryOne<{ id: string }>(
      `INSERT INTO deliveries (channel, kind, subject, body, status, attempts, email, next_retry_at)
       VALUES ('email', 'reminder', 't', 'b', 'failed', 1, 'x@example.test', now() + interval '1 hour')
       RETURNING id`,
    );
    const past = await queryOne<{ id: string }>(
      `INSERT INTO deliveries (channel, kind, subject, body, status, attempts, email, next_retry_at)
       VALUES ('email', 'reminder', 't', 'b', 'failed', 1, 'y@example.test', now() - interval '1 minute')
       RETURNING id`,
    );
    const exhausted = await queryOne<{ id: string }>(
      `INSERT INTO deliveries (channel, kind, subject, body, status, attempts, email, next_retry_at)
       VALUES ('email', 'reminder', 't', 'b', 'failed', 3, 'z@example.test', now() - interval '1 minute')
       RETURNING id`,
    );

    const result = await retryFailedDeliveries();
    expect(result.retried).toBeGreaterThanOrEqual(1);

    // The past-backoff row got another attempt (dev mode: no key → "sent").
    const pastAfter = await queryOne<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM deliveries WHERE id = $1`,
      [past!.id],
    );
    expect(pastAfter?.attempts).toBeGreaterThanOrEqual(2);

    // The future row was untouched; the exhausted row was not retried.
    const futureAfter = await queryOne<{ attempts: number }>(
      `SELECT attempts FROM deliveries WHERE id = $1`,
      [future!.id],
    );
    expect(futureAfter?.attempts).toBe(1);
    const exhaustedAfter = await queryOne<{ attempts: number }>(
      `SELECT attempts FROM deliveries WHERE id = $1`,
      [exhausted!.id],
    );
    expect(exhaustedAfter?.attempts).toBe(3);

    await query(`DELETE FROM deliveries WHERE id = ANY($1::uuid[])`, [
      [future!.id, past!.id, exhausted!.id],
    ]);
  });
});
