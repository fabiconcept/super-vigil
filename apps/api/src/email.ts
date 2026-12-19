import { config } from "./config.js";
import { query } from "./db.js";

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

/**
 * Sends through Resend and records the attempt in deliveries (FR-27
 * delivery tracking grows here in Phase 3). Without an API key the email is
 * logged locally so development still shows what would have been sent.
 */
export async function sendEmail(input: SendEmailInput): Promise<{ sent: boolean }> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO deliveries (channel, kind, user_id, subject, body, ref_type, ref_id)
     VALUES ('email', $1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.kind, input.userId ?? null, input.subject, input.text, input.refType ?? null, input.refId ?? null],
  );
  const deliveryId = rows[0]?.id;

  if (!config.resendApiKey) {
    console.log(`[email:dev] to=${input.to} subject=${input.subject}\n${input.text}`);
    if (deliveryId) {
      await query("UPDATE deliveries SET status = 'sent', sent_at = now(), attempts = 1 WHERE id = $1", [deliveryId]);
    }
    return { sent: false };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.resendApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    if (deliveryId) {
      await query("UPDATE deliveries SET status = 'sent', sent_at = now(), attempts = 1 WHERE id = $1", [deliveryId]);
    }
    return { sent: true };
  } catch (err) {
    console.error("[email] send failed", err);
    if (deliveryId) {
      await query(
        "UPDATE deliveries SET status = 'failed', attempts = 1, last_error = $2 WHERE id = $1",
        [deliveryId, String(err).slice(0, 500)],
      );
    }
    return { sent: false };
  }
}
