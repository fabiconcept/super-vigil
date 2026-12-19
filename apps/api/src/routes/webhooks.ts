import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";

/**
 * Resend webhook (svix-signed). Handles FR-27/FR-33 delivery events:
 * bounced/complained → mark the delivery bounced, stamp the address and
 * alert the owner; opened → mark the delivery opened.
 *
 * Without RESEND_WEBHOOK_SECRET the endpoint still accepts events (dev),
 * so the flow is testable locally.
 */
function verifySvix(
  signature: string | undefined,
  timestamp: string | undefined,
  payload: string,
): boolean {
  const secret = config.resendWebhookSecret;
  if (!secret) return true; // verification disabled
  if (!signature || !timestamp) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const mac = createHmac("sha256", key).update(`${timestamp}.${payload}`).digest("base64");

  const parts = signature.split(" ").map((p) => p.split("="));
  for (const [name, value] of parts) {
    if (name === "v1" && value) {
      const a = Buffer.from(mac);
      const b = Buffer.from(value);
      if (a.length === b.length && timingSafeEqual(a, b)) return true;
    }
  }
  return false;
}

interface ResendEvent {
  type?: string;
  created_at?: string;
  data?: Record<string, unknown>;
}

async function markBounced(providerId: string | null, email: string | null): Promise<boolean> {
  const row = providerId
    ? await queryOne<{ id: string }>(
        `UPDATE deliveries SET status = 'bounced', last_error = 'bounced by provider'
          WHERE provider_id = $1 AND channel = 'email'
          RETURNING id`,
        [providerId],
      )
    : email
      ? await queryOne<{ id: string }>(
          `UPDATE deliveries SET status = 'bounced', last_error = 'bounced by provider'
            WHERE email = $1 AND channel = 'email' AND status IN ('sent','failed')
            RETURNING id`,
          [email],
        )
      : null;
  if (email) {
    // Stop further sends to a dead address; in-app delivery continues.
    await query(
      `UPDATE users SET email_bounced_at = now()
        WHERE lower(email) = lower($1) AND email_bounced_at IS NULL`,
      [email],
    );
  }
  return Boolean(row);
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/webhooks/resend", async (req, reply) => {
    const raw = req.rawBody ?? "";
    if (!verifySvix(
      req.headers["svix-signature"] as string | undefined,
      req.headers["svix-timestamp"] as string | undefined,
      raw,
    )) {
      return reply.code(401).send({ error: "bad_signature" });
    }

    const event = (req.body ?? {}) as ResendEvent;
    const type = event.type ?? "";
    const data = event.data ?? {};
    const providerId =
      (typeof data.email_id === "string" ? data.email_id : null) ??
      (typeof data.id === "string" ? data.id : null);
    const email =
      (typeof data.email === "string" ? data.email : null) ??
      (Array.isArray(data.to) && typeof data.to[0] === "string" ? (data.to[0] as string) : null);

    if (type === "email.bounced" || type === "email.complained") {
      const marked = await markBounced(providerId, email);
      if (marked) {
        await notifyAdmins(
          {
            kind: "delivery",
            title: `Email bounced: ${email ?? providerId ?? "unknown"}`,
            body: "Further emails to this address are paused; in-app notifications continue.",
            severity: "warn",
            refType: "delivery",
            refId: providerId ?? undefined,
          },
          { ownerOnly: true },
        );
      }
      return { ok: true, event: type };
    }

    if (type === "email.opened" && providerId) {
      await query(
        `UPDATE deliveries SET status = 'opened', opened_at = COALESCE(opened_at, now())
          WHERE provider_id = $1 AND status = 'sent'`,
        [providerId],
      );
      return { ok: true, event: type };
    }

    return { ok: true, event: type || "ignored" };
  });
}
