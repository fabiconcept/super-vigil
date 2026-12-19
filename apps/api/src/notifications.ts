import { query } from "./db.js";

export interface NotifyInput {
  userId: string;
  kind: string;
  title: string;
  body?: string;
  severity?: "info" | "warn" | "error" | "critical";
  refType?: string;
  refId?: string;
}

/** In-app notification (approvals, alerts, reminders land here first). */
export async function notify(input: NotifyInput): Promise<void> {
  await query(
    `INSERT INTO notifications (user_id, kind, title, body, severity, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      input.userId,
      input.kind,
      input.title,
      input.body ?? null,
      input.severity ?? "info",
      input.refType ?? null,
      input.refId ?? null,
    ],
  );
}

/** Notify every admin (and the owner) — used for approvals and incidents. */
export async function notifyAdmins(
  input: Omit<NotifyInput, "userId">,
  opts: { ownerOnly?: boolean } = {},
): Promise<void> {
  const { rows } = await query<{ id: string }>(
    opts.ownerOnly
      ? "SELECT id FROM users WHERE is_owner"
      : "SELECT id FROM users WHERE platform_role = 'admin'",
  );
  for (const row of rows) {
    await notify({ ...input, userId: row.id });
  }
}
