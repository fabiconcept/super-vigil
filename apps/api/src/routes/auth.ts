import type { FastifyInstance } from "fastify";
import {
  attachIdentity,
  clearSessionCookie,
  issueSession,
  requireIdentity,
  resolveIdentity,
  setSessionCookie,
} from "../auth.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { config } from "../config.js";
import { createHash } from "node:crypto";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /** Exchange a platform bearer token for an AI-console session cookie. */
  app.post<{ Body: { token?: string } }>("/api/auth/exchange", async (req, reply) => {
    const token = req.body?.token?.trim();
    if (!token) return reply.code(400).send({ error: "token_required" });

    req.headers.authorization = `Bearer ${token}`;
    const identity = await resolveIdentity(req);
    if (!identity) return reply.code(401).send({ error: "invalid_platform_token" });

    const sessionToken = await issueSession(identity.userId);
    setSessionCookie(reply, sessionToken);
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "auth.sign_in",
      result: "ok",
      detail: "platform token exchange",
    });
    return { user: identity };
  });

  /** Local development sign-in (DEV_LOGIN=1 only). */
  app.post<{ Body: { name?: string; role?: string; email?: string } }>(
    "/api/auth/dev-login",
    async (req, reply) => {
      if (!config.devLogin) return reply.code(404).send({ error: "not_found" });
      const name = req.body?.name?.trim() || "Dev User";
      const role = req.body?.role === "admin" ? "admin" : "operator";
      const platformUserId = `dev:${sha(name).slice(0, 12)}`;

      const row = await queryOne<{ id: string }>(
        `INSERT INTO users (platform_user_id, name, platform_role, email, last_seen_at)
         VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (platform_user_id) DO UPDATE
           SET name = EXCLUDED.name, platform_role = EXCLUDED.platform_role, last_seen_at = now()
         RETURNING id`,
        [platformUserId, name, role, req.body?.email ?? null],
      );
      const sessionToken = await issueSession(row!.id);
      setSessionCookie(reply, sessionToken);
      const identity = await resolveIdentity(req);
      return { user: identity };
    },
  );

  app.get("/api/auth/me", async (req, reply) => {
    await attachIdentity(req);
    if (!req.identity) return reply.code(401).send({ error: "unauthorized" });
    return { user: req.identity };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const raw = req.cookies?.ai_session;
    if (raw) {
      await query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [sha(raw)]);
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  /** Profile: timezone + email + quiet hours (reminder/report delivery). */
  app.get("/api/auth/profile", async (req) => {
    const identity = requireIdentity(req);
    const row = await queryOne<{
      timezone: string;
      email: string | null;
      quiet_hours_start: number | null;
      quiet_hours_end: number | null;
    }>(
      `SELECT timezone, email, quiet_hours_start, quiet_hours_end
         FROM users WHERE id = $1`,
      [identity.userId],
    );
    return { profile: row ?? null };
  });

  app.patch<{
    Body: {
      timezone?: string;
      email?: string;
      quiet_hours_start?: number | null;
      quiet_hours_end?: number | null;
    };
  }>("/api/auth/profile", async (req) => {
    const identity = requireIdentity(req);
    const { timezone, email, quiet_hours_start, quiet_hours_end } = req.body ?? {};

    const validHour = (v: unknown): v is number | null =>
      v === null || v === undefined || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 23);
    if (!validHour(quiet_hours_start) || !validHour(quiet_hours_end)) {
      return { ok: false, error: "invalid_quiet_hours" };
    }

    await query(
      `UPDATE users
          SET timezone = COALESCE($2, timezone),
              email = COALESCE($3, email),
              quiet_hours_start = CASE WHEN $4::int IS NULL THEN quiet_hours_start ELSE $4::int END,
              quiet_hours_end = CASE WHEN $5::int IS NULL THEN quiet_hours_end ELSE $5::int END
        WHERE id = $1`,
      [
        identity.userId,
        timezone ?? null,
        email ?? null,
        quiet_hours_start === undefined ? null : quiet_hours_start,
        quiet_hours_end === undefined ? null : quiet_hours_end,
      ],
    );

    // The owner's timezone drives the 7:00 report schedules (FR-24).
    if (timezone) {
      const owner = await queryOne<{ is_owner: boolean }>(
        "SELECT is_owner FROM users WHERE id = $1",
        [identity.userId],
      );
      if (owner?.is_owner) {
        await query(
          `UPDATE schedules SET timezone = $1
            WHERE kind = 'report' AND name IN ('daily report', 'weekly summary')`,
          [timezone],
        );
      }
    }
    return { ok: true };
  });
}
