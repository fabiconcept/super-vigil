import type { FastifyInstance } from "fastify";
import type { Identity } from "@ai/shared";
import { requireIdentity, setSessionCookie } from "../auth.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { createApproval } from "../approvals/engine.js";
import {
  completeOnboardingTask,
  ensureOnboardingTasks,
  getOnboardingDashboard,
  getOnboardingStatus,
} from "../onboarding/checklist.js";
import {
  acceptInvite,
  createInviteRow,
  resendInvite,
  revokeInvite,
} from "../onboarding/invites.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface InviteResult {
  invite_id: string;
  approval: { id: string };
}

/**
 * Prepares a member invite (FR-28): validates, stores a pending invite and
 * opens a tier-3 approval. No token exists yet — it is minted only when the
 * owner approves, inside the server-side execution.
 */
export async function handleInviteMember(
  identity: Identity,
  input: { name?: unknown; role?: unknown; email?: unknown; level?: unknown },
): Promise<InviteResult | { error: string }> {
  if (identity.platformRole !== "admin") return { error: "admins_only" };

  const name = typeof input.name === "string" ? input.name.trim() : "";
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const role = input.role === "admin" ? "admin" : input.role === "operator" ? "operator" : null;
  const level =
    typeof input.level === "number" && Number.isInteger(input.level) && input.level >= 1 && input.level <= 5
      ? input.level
      : null;
  if (!name || name.length > 200) return { error: "name_required" };
  if (!role) return { error: "role_must_be_admin_or_operator" };
  if (!EMAIL_RE.test(email)) return { error: "valid_email_required" };

  const invite = await createInviteRow({
    name,
    role,
    email,
    level,
    createdBy: identity.userId,
  });

  const previewTitle = `Invite ${name} as ${role}`;
  const previewBody =
    `Prepare an invite for ${name} (${email}).\n\n` +
    `Role: ${role}${level != null ? ` · level ${level}` : ""}\n` +
    `What happens on approval: the account is created in the platform's admin system, ` +
    `a one-time sign-in link is emailed directly to ${email}, and the link expires in 7 days.\n` +
    `The token never appears in chat or in this card.\n\n` +
    `How to undo: revoke the invite from the Onboarding dashboard before it is accepted ` +
    `(or remove the teammate in the platform).`;

  const approval = await createApproval({
    requester: identity,
    tier: 3,
    actionType: "user.invite",
    payload: { invite_id: invite.id, name, role, email, level },
    previewTitle,
    previewBody,
    threadId: null,
  });

  await query(`UPDATE invites SET approval_id = $2, updated_at = now() WHERE id = $1`, [
    invite.id,
    approval.id,
  ]);

  return { invite_id: invite.id, approval: { id: approval.id } };
}

export async function onboardingRoutes(app: FastifyInstance): Promise<void> {
  /** The signed-in member's own checklist (FR-29/FR-30). */
  app.get("/api/onboarding/me", async (req) => {
    const identity = requireIdentity(req);
    await ensureOnboardingTasks(identity.userId);
    const status = await getOnboardingStatus(identity.userId);
    return { ...status, role: identity.platformRole };
  });

  /** Marks one checklist task done (used by the console's checklist UI). */
  app.post<{ Params: { key: string } }>(
    "/api/onboarding/tasks/:key/complete",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const result = await completeOnboardingTask(identity.userId, req.params.key);
      if (!result.completed && result.status.total === 0) {
        return reply.code(404).send({ error: "no_checklist" });
      }
      return { ok: result.completed, ...result.status };
    },
  );

  /** Owner/admin dashboard: invites, team progress, metrics (FR-30). */
  app.get("/api/onboarding/dashboard", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") {
      return reply.code(403).send({ error: "admins_only" });
    }
    return getOnboardingDashboard();
  });

  /** Re-emails an unaccepted invite with a fresh one-time link. */
  app.post<{ Params: { id: string } }>("/api/invites/:id/resend", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins_only" });
    const result = await resendInvite(req.params.id);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "invite.resend",
      targetType: "invite",
      targetId: req.params.id,
      result: "ok",
    });
    return { ok: true };
  });

  /** Revokes an unaccepted invite. */
  app.delete<{ Params: { id: string } }>("/api/invites/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins_only" });
    const result = await revokeInvite(req.params.id);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "invite.revoke",
      targetType: "invite",
      targetId: req.params.id,
      result: "ok",
    });
    return { ok: true };
  });

  /**
   * Public: exchanges a one-time sign-in link for a session cookie (FR-28).
   * The raw token is consumed here and never echoed back.
   */
  app.post<{ Body: { token?: string } }>("/api/auth/invite/accept", async (req, reply) => {
    const raw = req.body?.token?.trim();
    if (!raw) return reply.code(400).send({ error: "token_required" });
    const result = await acceptInvite(raw);
    if ("error" in result) {
      return reply.code(result.error === "invalid_invite" ? 401 : 409).send({ error: result.error });
    }
    setSessionCookie(reply, result.sessionToken);
    const row = await queryOne<{
      user_id: string;
      name: string;
      platform_role: "admin" | "operator";
      is_owner: boolean;
      level: number | null;
    }>(
      `SELECT id AS user_id, name, platform_role, is_owner, level FROM users WHERE id = $1`,
      [result.userId],
    );
    if (!row) return reply.code(500).send({ error: "user_missing" });
    return {
      user: {
        userId: row.user_id,
        name: row.name,
        platformRole: row.platform_role,
        isOwner: row.is_owner,
        level: row.level,
      },
    };
  });
}
