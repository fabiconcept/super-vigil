import { config } from "./config.js";
import { query, queryOne } from "./db.js";

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
  kind: string;
  userId?: string | null;
  refType?: string | null;
  refId?: string | null;
}

/** FR-27: failed sends retry with backoff (5m, 15m) up to 3 attempts. */
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MIN = [5, 15];

interface DeliveryRow {
  id: string;
  email: string | null;
  subject: string | null;
  body: string | null;
  attempts: number;
}

async function performSend(row: {
  to: string;
  subject: string;
  html: string;
  text: string;
}): Promise<{ providerId: string | null }> {
  if (!config.resendApiKey) {
    console.log(`[email:dev] to=${row.to} subject=${row.subject}\n${row.text}`);
    return { providerId: null };
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.resendApiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: config.emailFrom,
      to: [row.to],
      subject: row.subject,
      html: row.html,
      text: row.text,
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json().catch(() => ({}))) as { id?: string };
  return { providerId: data.id ?? null };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Sends through Resend and records the attempt in deliveries (FR-27).
 * Without an API key the email is logged locally so development still shows
 * what would have been sent. Failures schedule a retry via next_retry_at.
 */
export async function sendEmail(input: SendEmailInput): Promise<{ sent: boolean }> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO deliveries (channel, kind, user_id, subject, body, ref_type, ref_id, email, attempts)
     VALUES ('email', $1, $2, $3, $4, $5, $6, $7, 0)
     RETURNING id`,
    [
      input.kind,
      input.userId ?? null,
      input.subject,
      input.text,
      input.refType ?? null,
      input.refId ?? null,
      input.to,
    ],
  );
  const deliveryId = rows[0]?.id;
  if (!deliveryId) return { sent: false };
  return attemptDelivery(deliveryId, input);
}

/** One attempt against an existing deliveries row; schedules retries on failure. */
export async function attemptDelivery(
  deliveryId: string,
  input?: { to?: string; subject?: string; html?: string; text?: string },
): Promise<{ sent: boolean }> {
  const row = input?.to
    ? { id: deliveryId, email: input.to, subject: input.subject ?? "", body: input.text ?? "", attempts: 0 }
    : await queryOne<DeliveryRow>(
        "SELECT id, email, subject, body, attempts FROM deliveries WHERE id = $1",
        [deliveryId],
      );
  if (!row?.email) return { sent: false };

  const subject = input?.subject ?? row.subject ?? "";
  const text = input?.text ?? row.body ?? "";
  const html = input?.html ?? `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;

  try {
    const { providerId } = await performSend({ to: row.email, subject, html, text });
    await query(
      `UPDATE deliveries
          SET status = 'sent', sent_at = now(), attempts = attempts + 1,
              provider_id = COALESCE($2, provider_id), next_retry_at = NULL,
              last_error = NULL
        WHERE id = $1`,
      [deliveryId, providerId],
    );
    return { sent: true };
  } catch (err) {
    const message = String(err).slice(0, 500);
    const attempts = row.attempts + 1;
    const retryIn = attempts < MAX_ATTEMPTS ? RETRY_BACKOFF_MIN[attempts - 1] ?? 15 : null;
    await query(
      `UPDATE deliveries
          SET status = 'failed', attempts = $2, last_error = $3,
              next_retry_at = CASE WHEN $4::int IS NULL THEN NULL
                                   ELSE now() + ($4 || ' minutes')::interval END
        WHERE id = $1`,
      [deliveryId, attempts, message, retryIn == null ? null : String(retryIn)],
    );
    console.error("[email] send failed", message);
    return { sent: false };
  }
}

/** Retry every failed delivery whose backoff has elapsed (delivery_retry job). */
export async function retryFailedDeliveries(now = new Date()): Promise<{ retried: number; sent: number }> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM deliveries
      WHERE channel = 'email' AND status = 'failed'
        AND attempts < $2
        AND (next_retry_at IS NULL OR next_retry_at <= $1)
      ORDER BY next_retry_at NULLS FIRST
      LIMIT 20`,
    [now.toISOString(), MAX_ATTEMPTS],
  );
  let sent = 0;
  for (const row of rows) {
    const result = await attemptDelivery(row.id);
    if (result.sent) sent += 1;
  }
  return { retried: rows.length, sent };
}
