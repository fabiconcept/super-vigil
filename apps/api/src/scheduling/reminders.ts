import { audit } from "../audit.js";
import { sendEmail } from "../email.js";
import { query, queryOne } from "../db.js";
import { notify, notifyAdmins } from "../notifications.js";
import { completeOnboardingTask } from "../onboarding/checklist.js";

/** Reminders due in the same tick for one user are delivered together. */
export const BATCH_WINDOW_MIN = 15;
/** An unacknowledged delivery is re-sent after this long, up to max_nudges. */
export const NUDGE_AFTER_MIN = 30;
/** After the last nudge the reminder escalates to the owner (FR-23). */
export const MAX_NUDGES = 2;

export interface ReminderRow {
  id: string;
  user_id: string;
  thread_id: string | null;
  text: string;
  due_at: string;
  timezone: string;
  status: "pending" | "snoozed" | "delivered" | "acknowledged" | "cancelled" | "escalated";
  snooze_until: string | null;
  nudge_count: number;
  max_nudges: number;
  delivered_at: string | null;
  acknowledged_at: string | null;
  escalated_at: string | null;
  created_by: string | null;
  created_at: string;
}

interface RecipientRow {
  email: string | null;
  timezone: string;
  quiet_hours_start: number | null;
  quiet_hours_end: number | null;
  email_bounced_at: string | null;
}

/** Wall-clock hour of `date` in the given IANA timezone (falls back to UTC). */
export function localHour(date: Date, timeZone: string): number {
  try {
    const part = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    return Number(part.find((p) => p.type === "hour")?.value ?? "0");
  } catch {
    return date.getUTCHours();
  }
}

/** True when the local time sits inside the user's quiet-hours window. */
export function inQuietHours(
  user: Pick<RecipientRow, "timezone" | "quiet_hours_start" | "quiet_hours_end">,
  now: Date,
): boolean {
  const { quiet_hours_start: start, quiet_hours_end: end } = user;
  if (start == null || end == null || start === end) return false;
  const h = localHour(now, user.timezone);
  return start < end ? h >= start && h < end : h >= start || h < end;
}

/** Format a timestamp in the recipient's timezone for notifications/email. */
export function formatInTz(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export interface CreateReminderInput {
  userId: string;
  threadId?: string | null;
  text: string;
  dueAt: Date | string;
  timezone?: string;
  createdBy?: string;
  actorName?: string;
  onBehalfOf?: string;
}

/** Tier 1 (automatic, logged): create a reminder for a user. */
export async function createReminder(input: CreateReminderInput): Promise<ReminderRow> {
  const text = input.text.trim();
  if (!text) throw new Error("reminder text is empty");
  if (text.length > 1000) throw new Error("reminder text too long");
  const dueAt = input.dueAt instanceof Date ? input.dueAt : new Date(input.dueAt);
  if (Number.isNaN(dueAt.getTime())) throw new Error("invalid due time");

  const tz =
    input.timezone ??
    (
      await queryOne<{ timezone: string }>("SELECT timezone FROM users WHERE id = $1", [
        input.userId,
      ])
    )?.timezone ??
    "UTC";

  const { rows } = await query<ReminderRow>(
    `INSERT INTO reminders (user_id, thread_id, text, due_at, timezone, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [input.userId, input.threadId ?? null, text, dueAt.toISOString(), tz, input.createdBy ?? input.userId],
  );
  const reminder = rows[0]!;

  await audit({
    actorId: input.createdBy ?? input.userId,
    actorName: input.actorName ?? null,
    onBehalfOf: input.onBehalfOf ?? null,
    action: "reminder.create",
    targetType: "reminder",
    targetId: reminder.id,
    inputs: { text, due_at: dueAt.toISOString() },
    result: "ok",
    threadId: input.threadId ?? null,
  });
  // FR-29: creating a real reminder is a starter task completing itself.
  void completeOnboardingTask(input.userId, "create_reminder");
  return reminder;
}

export async function listReminders(
  userId: string,
  opts: { status?: string; limit?: number } = {},
): Promise<ReminderRow[]> {
  const { rows } = await query<ReminderRow>(
    `SELECT * FROM reminders
      WHERE user_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY (status IN ('acknowledged','cancelled','escalated')), due_at ASC
      LIMIT $3`,
    [userId, opts.status ?? null, opts.limit ?? 100],
  );
  return rows;
}

async function ownReminder(id: string, userId: string): Promise<ReminderRow | null> {
  return queryOne<ReminderRow>(
    "SELECT * FROM reminders WHERE id = $1 AND user_id = $2",
    [id, userId],
  );
}

/** Snooze a reminder (default 10 minutes); resets the nudge cycle. */
export async function snoozeReminder(
  id: string,
  userId: string,
  minutes = 10,
): Promise<{ reminder?: ReminderRow; error?: string }> {
  const current = await ownReminder(id, userId);
  if (!current) return { error: "not_found" };
  if (current.status === "acknowledged" || current.status === "cancelled") {
    return { error: "already_closed" };
  }
  const until = new Date(Date.now() + Math.max(1, minutes) * 60_000);
  const { rows } = await query<ReminderRow>(
    `UPDATE reminders
        SET status = 'snoozed', snooze_until = $2, nudge_count = 0,
            delivered_at = NULL, updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, until.toISOString()],
  );
  await audit({
    actorId: userId,
    actorName: "user",
    action: "reminder.snooze",
    targetType: "reminder",
    targetId: id,
    inputs: { minutes, until: until.toISOString() },
    result: "ok",
  });
  return { reminder: rows[0] };
}

/** Acknowledge: the recipient confirms they saw it (FR-27). */
export async function acknowledgeReminder(
  id: string,
  userId: string,
): Promise<{ reminder?: ReminderRow; error?: string }> {
  const current = await ownReminder(id, userId);
  if (!current) return { error: "not_found" };
  if (current.status === "cancelled") return { error: "already_closed" };
  const { rows } = await query<ReminderRow>(
    `UPDATE reminders
        SET status = 'acknowledged', acknowledged_at = now(), updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id],
  );
  // Tie the ack back to the delivery record for FR-27 tracking.
  await query(
    `UPDATE deliveries SET acknowledged_at = now(), status = 'acknowledged'
      WHERE ref_type = 'reminder' AND ref_id = $1 AND acknowledged_at IS NULL`,
    [id],
  );
  await audit({
    actorId: userId,
    actorName: "user",
    action: "reminder.ack",
    targetType: "reminder",
    targetId: id,
    result: "ok",
  });
  return { reminder: rows[0] };
}

export async function cancelReminder(
  id: string,
  userId: string,
): Promise<{ reminder?: ReminderRow; error?: string }> {
  const current = await ownReminder(id, userId);
  if (!current) return { error: "not_found" };
  if (current.status === "acknowledged" || current.status === "cancelled") {
    return { error: "already_closed" };
  }
  const { rows } = await query<ReminderRow>(
    `UPDATE reminders SET status = 'cancelled', updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id],
  );
  await audit({
    actorId: userId,
    actorName: "user",
    action: "reminder.cancel",
    targetType: "reminder",
    targetId: id,
    result: "ok",
  });
  return { reminder: rows[0] };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function deliverBatch(
  recipient: RecipientRow & { id: string; name: string },
  due: ReminderRow[],
  now: Date,
): Promise<void> {
  const lines = due.map(
    (r, i) => `${i + 1}. ${r.text} — due ${formatInTz(new Date(r.due_at), r.timezone)}`,
  );
  const title =
    due.length === 1 ? `Reminder: ${due[0]!.text.slice(0, 80)}` : `${due.length} reminders`;
  const body = lines.join("\n");

  await notify({
    userId: recipient.id,
    kind: "reminder",
    title,
    body,
    severity: "info",
    refType: "reminder",
    refId: due[0]!.id,
  });

  const ids = due.map((r) => r.id);
  await query(
    `UPDATE reminders
        SET status = 'delivered', delivered_at = $2, snooze_until = NULL,
            nudge_count = CASE WHEN status = 'snoozed' THEN 0 ELSE nudge_count END,
            updated_at = now()
      WHERE id = ANY($1::uuid[])`,
    [ids, now.toISOString()],
  );

  // Email is best-effort: no address, or a bounced address, stays in-app only.
  if (recipient.email && !recipient.email_bounced_at) {
    await sendEmail({
      to: recipient.email,
      subject: title,
      html: `<p>${lines.map((l) => escapeHtml(l)).join("<br>")}</p>`,
      text: `${body}\n\nOpen your reminders: ${process.env.PUBLIC_URL ?? "http://localhost:4000"}/`,
      kind: "reminder",
      userId: recipient.id,
      refType: "reminder",
      refId: due[0]!.id,
    });
  }
}

/**
 * Deliver every due reminder, batching per user (FR-23). Users inside their
 * quiet-hours window are skipped entirely — their reminders go out when the
 * window ends, with the original due time preserved.
 */
async function deliverDue(now: Date): Promise<number> {
  const { rows } = await query<
    ReminderRow & { recipient_id: string; email: string | null; name: string } & RecipientRow
  >(
    `SELECT r.*, u.id AS recipient_id, u.name, u.email, u.timezone,
            u.quiet_hours_start, u.quiet_hours_end, u.email_bounced_at
       FROM reminders r
       JOIN users u ON u.id = r.user_id
      WHERE (r.status = 'pending' AND r.due_at <= $1)
         OR (r.status = 'snoozed' AND r.snooze_until <= $1)
      ORDER BY r.user_id, r.due_at`,
    [now.toISOString()],
  );

  const byUser = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byUser.get(row.recipient_id) ?? [];
    list.push(row);
    byUser.set(row.recipient_id, list);
  }

  let delivered = 0;
  for (const list of byUser.values()) {
    const first = list[0]!;
    const recipient: RecipientRow & { id: string; name: string } = {
      id: first.recipient_id,
      name: first.name,
      email: first.email,
      timezone: first.timezone,
      quiet_hours_start: first.quiet_hours_start,
      quiet_hours_end: first.quiet_hours_end,
      email_bounced_at: first.email_bounced_at,
    };
    // Quiet hours: skip the whole user this tick; due_at stays as-is.
    if (inQuietHours(recipient, now)) continue;
    await deliverBatch(recipient, list, now);
    delivered += list.length;
  }
  return delivered;
}

/** Re-send unacknowledged deliveries, then escalate repeated misses (FR-23). */
async function nudgeAndEscalate(now: Date): Promise<{ nudged: number; escalated: number }> {
  const stale = new Date(now.getTime() - NUDGE_AFTER_MIN * 60_000);
  const { rows } = await query<ReminderRow>(
    `SELECT * FROM reminders
      WHERE status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at <= $1
      ORDER BY delivered_at`,
    [stale.toISOString()],
  );

  let nudged = 0;
  let escalated = 0;
  for (const r of rows) {
    if (r.nudge_count >= r.max_nudges) {
      await query(
        `UPDATE reminders SET status = 'escalated', escalated_at = now(), updated_at = now()
          WHERE id = $1`,
        [r.id],
      );
      await notifyAdmins(
        {
          kind: "reminder",
          title: `Reminder missed: ${r.text.slice(0, 80)}`,
          body: `This reminder for you has been waiting since ${formatInTz(new Date(r.due_at), r.timezone)} and was not acknowledged after ${r.nudge_count} nudges.`,
          severity: "warn",
          refType: "reminder",
          refId: r.id,
        },
        { ownerOnly: true },
      );
      await audit({
        actorId: r.created_by ?? r.user_id,
        actorName: "system",
        action: "reminder.escalate",
        targetType: "reminder",
        targetId: r.id,
        inputs: { nudge_count: r.nudge_count },
        result: "ok",
      });
      escalated += 1;
      continue;
    }

    const recipient = await queryOne<RecipientRow & { id: string }>(
      `SELECT id, email, timezone, quiet_hours_start, quiet_hours_end, email_bounced_at
         FROM users WHERE id = $1`,
      [r.user_id],
    );
    // Quiet hours defer the nudge without consuming a nudge slot.
    if (recipient && inQuietHours(recipient, now)) {
      await query(`UPDATE reminders SET delivered_at = $2 WHERE id = $1`, [
        r.id,
        now.toISOString(),
      ]);
      continue;
    }

    await query(
      `UPDATE reminders
          SET nudge_count = nudge_count + 1, delivered_at = $2, updated_at = now()
        WHERE id = $1`,
      [r.id, now.toISOString()],
    );
    if (recipient) {
      await notify({
        userId: r.user_id,
        kind: "reminder",
        title: `Still open: ${r.text.slice(0, 80)}`,
        body: `Nudge ${r.nudge_count + 1} of ${r.max_nudges}. Snooze or acknowledge it.`,
        severity: "warn",
        refType: "reminder",
        refId: r.id,
      });
      if (recipient.email && !recipient.email_bounced_at) {
        await sendEmail({
          to: recipient.email,
          subject: `Still open: ${r.text.slice(0, 80)}`,
          html: `<p>${escapeHtml(r.text)}</p><p>This reminder has not been acknowledged yet.</p>`,
          text: `${r.text}\n\nThis reminder has not been acknowledged yet.`,
          kind: "reminder_nudge",
          userId: r.user_id,
          refType: "reminder",
          refId: r.id,
        });
      }
    }
    nudged += 1;
  }
  return { nudged, escalated };
}

export interface TickResult {
  delivered: number;
  nudged: number;
  escalated: number;
}

/** One reminder sweep: deliver due batches, then nudge/escalate stale ones. */
export async function reminderTick(now = new Date()): Promise<TickResult> {
  const delivered = await deliverDue(now);
  const { nudged, escalated } = await nudgeAndEscalate(now);
  return { delivered, nudged, escalated };
}
