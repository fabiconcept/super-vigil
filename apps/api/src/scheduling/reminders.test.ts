import { afterAll, beforeAll, describe, expect, it } from "vitest";

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import { closePool, query, queryOne } from "../db.js";
import {
  acknowledgeReminder,
  createReminder,
  inQuietHours,
  formatInTz,
  localHour,
  MAX_NUDGES,
  reminderTick,
  snoozeReminder,
  cancelReminder,
  listReminders,
} from "./reminders.js";

const RUN = Date.now().toString(36);

describe("quiet hours + timezone helpers (T3.2)", () => {
  const base = {
    timezone: "America/New_York",
    quiet_hours_start: 22,
    quiet_hours_end: 7,
  };

  it("computes the local hour in a timezone", () => {
    expect(localHour(new Date("2026-12-19T12:00:00Z"), "America/New_York")).toBe(7);
    expect(localHour(new Date("2026-12-19T12:00:00Z"), "UTC")).toBe(12);
    expect(localHour(new Date("2026-12-19T12:00:00Z"), "Not/AZone")).toBe(12);
  });

  it("detects quiet windows, including midnight-crossing ones", () => {
    // 03:00 UTC = 22:00 previous day in NY → inside 22–7.
    expect(inQuietHours(base, new Date("2026-12-20T03:00:00Z"))).toBe(true);
    // 12:00 UTC = 07:00 NY → window is [22, 7) so 07:00 is outside.
    expect(inQuietHours(base, new Date("2026-12-19T12:00:00Z"))).toBe(false);
    // 00:00 UTC = 19:00 NY → outside.
    expect(inQuietHours(base, new Date("2026-12-20T00:00:00Z"))).toBe(false);
    // No window configured → never quiet.
    expect(inQuietHours({ ...base, quiet_hours_start: null, quiet_hours_end: null }, new Date())).toBe(false);
    // Same start/end → zero-width window.
    expect(inQuietHours({ ...base, quiet_hours_end: 22 }, new Date("2026-12-20T03:00:00Z"))).toBe(false);
  });

  it("formats timestamps in the recipient's zone", () => {
    const s = formatInTz(new Date("2026-12-19T12:00:00Z"), "America/New_York");
    expect(s).toContain("07:00");
  });
});

dbDescribe("reminder lifecycle (T3.2)", () => {
  let userId: string;
  let ownerId: string;
  let emailUser: string;

  beforeAll(async () => {
    const u = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, email, timezone)
       VALUES ($1, $2, $3, 'UTC') RETURNING id`,
      [`rt:${RUN}`, `ReminderTester${RUN}`, `rt-${RUN}@example.test`],
    );
    userId = u!.id;
    const o = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, is_owner, timezone)
       VALUES ($1, $2, TRUE, 'UTC') RETURNING id`,
      [`rt-owner:${RUN}`, `ReminderOwner${RUN}`],
    );
    ownerId = o!.id;
    const e = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, email, timezone)
       VALUES ($1, $2, $3, 'UTC') RETURNING id`,
      [`rt-email:${RUN}`, `ReminderEmail${RUN}`, `rte-${RUN}@example.test`],
    );
    emailUser = e!.id;
  });

  afterAll(async () => {
    const { purgeTestUsersByPlatformIds } = await import("../test-helpers.js");
    await purgeTestUsersByPlatformIds([
      `rt:${RUN}`,
      `rt-owner:${RUN}`,
      `rt-email:${RUN}`,
    ]);
    await closePool();
  });

  it("delivers a due reminder in-app and marks it delivered", async () => {
    const r = await createReminder({
      userId,
      text: "Call the vendor",
      dueAt: new Date(Date.now() - 1000),
      createdBy: userId,
    });
    expect(r.status).toBe("pending");

    const t = await reminderTick(new Date());
    expect(t.delivered).toBeGreaterThanOrEqual(1);

    const after = await queryOne<{ status: string; delivered_at: string | null }>(
      "SELECT status, delivered_at FROM reminders WHERE id = $1",
      [r.id],
    );
    expect(after?.status).toBe("delivered");
    expect(after?.delivered_at).toBeTruthy();

    const notif = await queryOne<{ title: string }>(
      `SELECT title FROM notifications WHERE user_id = $1 AND ref_type = 'reminder' AND ref_id = $2`,
      [userId, r.id],
    );
    expect(notif?.title).toContain("Call the vendor");
  });

  it("batches reminders due together into one notification", async () => {
    const a = await createReminder({
      userId,
      text: `Batch A ${RUN}`,
      dueAt: new Date(Date.now() - 60_000),
      createdBy: userId,
    });
    const b = await createReminder({
      userId,
      text: `Batch B ${RUN}`,
      dueAt: new Date(Date.now() - 59_000),
      createdBy: userId,
    });

    await reminderTick(new Date());

    // One notification only, carrying the first (earliest) reminder as ref.
    const notifs = await query<{ id: string }>(
      `SELECT id FROM notifications
        WHERE user_id = $1 AND kind = 'reminder' AND ref_id = $2`,
      [userId, a.id],
    );
    expect(notifs.rows.length).toBe(1);

    const bAfter = await queryOne<{ status: string }>(
      "SELECT status FROM reminders WHERE id = $1",
      [b.id],
    );
    expect(bAfter?.status).toBe("delivered");
  });

  it("snoozes, then delivers again after the snooze expires", async () => {
    const r = await createReminder({
      userId,
      text: `Snooze me ${RUN}`,
      dueAt: new Date(Date.now() - 1000),
      createdBy: userId,
    });
    await reminderTick(new Date());
    const s = await snoozeReminder(r.id, userId, 30);
    expect(s.reminder?.status).toBe("snoozed");
    expect(s.reminder?.snooze_until).toBeTruthy();

    // Not yet due again → tick leaves it snoozed.
    await reminderTick(new Date());
    let row = await queryOne<{ status: string }>("SELECT status FROM reminders WHERE id = $1", [r.id]);
    expect(row?.status).toBe("snoozed");

    // Simulate the snooze expiring.
    await query(`UPDATE reminders SET snooze_until = now() - interval '1 minute' WHERE id = $1`, [r.id]);
    await reminderTick(new Date());
    row = await queryOne<{ status: string }>("SELECT status FROM reminders WHERE id = $1", [r.id]);
    expect(row?.status).toBe("delivered");
  });

  it("re-nudges unacknowledged reminders, then escalates to the owner", async () => {
    const r = await createReminder({
      userId,
      text: `Nudge target ${RUN}`,
      dueAt: new Date(Date.now() - 1000),
      createdBy: userId,
    });
    await reminderTick(new Date());

    // Age the delivery past the nudge window for every cycle.
    for (let i = 0; i < MAX_NUDGES; i++) {
      await query(
        `UPDATE reminders SET delivered_at = now() - interval '40 minutes' WHERE id = $1`,
        [r.id],
      );
      const t = await reminderTick(new Date());
      expect(t.nudged + t.escalated).toBeGreaterThanOrEqual(1);
    }

    // One more pass after max nudges → escalation.
    await query(
      `UPDATE reminders SET delivered_at = now() - interval '40 minutes' WHERE id = $1`,
      [r.id],
    );
    const final = await reminderTick(new Date());
    expect(final.escalated).toBeGreaterThanOrEqual(1);

    const row = await queryOne<{ status: string; escalated_at: string | null }>(
      "SELECT status, escalated_at FROM reminders WHERE id = $1",
      [r.id],
    );
    expect(row?.status).toBe("escalated");
    expect(row?.escalated_at).toBeTruthy();

    const ownerNotif = await queryOne<{ id: string }>(
      `SELECT id FROM notifications WHERE user_id = $1 AND ref_type = 'reminder' AND ref_id = $2`,
      [ownerId, r.id],
    );
    expect(ownerNotif).toBeTruthy();
  });

  it("holds quiet-hours users until the window ends", async () => {
    // Quiet window 0–23 local: at 12:00 UTC the local hour in NY is 07:00
    // → quiet. The reminder is due at 11:00 UTC, before the tick.
    await query(
      `UPDATE users SET timezone = 'America/New_York', quiet_hours_start = 0, quiet_hours_end = 23
        WHERE id = $1`,
      [userId],
    );
    const r = await createReminder({
      userId,
      text: `Quiet holder ${RUN}`,
      dueAt: new Date("2026-12-19T11:00:00Z"),
      createdBy: userId,
    });

    await reminderTick(new Date("2026-12-19T12:00:00Z"));
    const held = await queryOne<{ status: string }>(
      "SELECT status FROM reminders WHERE id = $1",
      [r.id],
    );
    expect(held?.status).toBe("pending");

    // Open the window and deliver for real (due_at is in the past).
    await query(`UPDATE users SET quiet_hours_start = NULL, quiet_hours_end = NULL WHERE id = $1`, [userId]);
    await reminderTick(new Date());
    const after = await queryOne<{ status: string }>(
      "SELECT status FROM reminders WHERE id = $1",
      [r.id],
    );
    expect(after?.status).toBe("delivered");
  });

  it("acknowledge and cancel close a reminder; foreign ids are not found", async () => {
    const r = await createReminder({
      userId,
      text: `Ack me ${RUN}`,
      dueAt: new Date(Date.now() - 1000),
      createdBy: userId,
    });
    await reminderTick(new Date());

    const ack = await acknowledgeReminder(r.id, userId);
    expect(ack.reminder?.status).toBe("acknowledged");

    // A different user cannot touch it.
    const foreign = await acknowledgeReminder(r.id, emailUser);
    expect(foreign.error).toBe("not_found");

    const c = await createReminder({
      userId,
      text: `Cancel me ${RUN}`,
      dueAt: new Date(Date.now() + 3600_000),
      createdBy: userId,
    });
    const cancelled = await cancelReminder(c.id, userId);
    expect(cancelled.reminder?.status).toBe("cancelled");

    const list = await listReminders(userId, { status: "acknowledged" });
    expect(list.some((x) => x.id === r.id)).toBe(true);
  });

  it("skips email delivery for bounced addresses", async () => {
    await query(`UPDATE users SET email_bounced_at = now() WHERE id = $1`, [emailUser]);
    const r = await createReminder({
      userId: emailUser,
      text: `Bounced mail ${RUN}`,
      dueAt: new Date(Date.now() - 1000),
      createdBy: emailUser,
    });
    await reminderTick(new Date());
    const delivered = await queryOne<{ status: string }>(
      "SELECT status FROM reminders WHERE id = $1",
      [r.id],
    );
    expect(delivered?.status).toBe("delivered");

    // No email delivery row was attempted for this user's reminder.
    const emails = await query(
      `SELECT id FROM deliveries WHERE user_id = $1 AND kind IN ('reminder','reminder_nudge')
         AND created_at >= now() - interval '1 minute'`,
      [emailUser],
    );
    expect(emails.rows.length).toBe(0);
  });
});
