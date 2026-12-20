import { randomBytes, createHash } from "node:crypto";
import { config } from "../config.js";
import { query, queryOne } from "../db.js";
import { sendEmail } from "../email.js";
import { audit } from "../audit.js";
import { issueSession } from "../auth.js";
import { createPlatformMember } from "../platform.js";
import { ensureOnboardingTasks } from "./checklist.js";

/**
 * Invite lifecycle (FR-28): prepare → owner approval → platform account +
 * one-time sign-in link emailed directly through Resend → accept.
 *
 * The raw token exists only inside this module and the email body — it is
 * never returned to a caller, so it can never enter the model's context.
 */

const hash = (raw: string): string => createHash("sha256").update(raw).digest("hex");

export interface InviteRow {
  id: string;
  name: string;
  role: "admin" | "operator";
  level: number | null;
  email: string;
  status: string;
  token_hash: string | null;
  expires_at: Date | null;
  accepted_at: Date | null;
  platform_user_id: string | null;
  user_id: string | null;
  approval_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface PrepareInviteInput {
  name: string;
  role: "admin" | "operator";
  email: string;
  level?: number | null;
  createdBy: string;
}

/** Inserts the pending invite row (no token yet — that comes at approval). */
export async function createInviteRow(input: PrepareInviteInput): Promise<InviteRow> {
  const { rows } = await query<InviteRow>(
    `INSERT INTO invites (name, role, level, email, status, created_by)
     VALUES ($1, $2, $3, $4, 'pending', $5)
     RETURNING *`,
    [input.name, input.role, input.level ?? null, input.email, input.createdBy],
  );
  return rows[0]!;
}

export async function getInvite(id: string): Promise<InviteRow | null> {
  return queryOne<InviteRow>("SELECT * FROM invites WHERE id = $1", [id]);
}

function inviteEmailText(name: string, link: string, platformToken: string | null): string {
  const lines = [
    `Hi ${name},`,
    "",
    "You've been invited to the AI Ops Console.",
    "",
    `One-time sign-in link (expires in ${Math.round(config.inviteTtlHours / 24)} days, usable once):`,
    link,
    "",
  ];
  if (platformToken) {
    lines.push(
      "Your platform access token (for the main platform and the mobile app — treat it like a password):",
      platformToken,
      "",
    );
  }
  lines.push(
    "If you weren't expecting this, ignore this email and tell the owner.",
    "",
    "— AI Operations Assistant",
  );
  return lines.join("\n");
}

function inviteEmailHtml(name: string, link: string, platformToken: string | null): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tokenBlock = platformToken
    ? `<p style="font-size:13px;color:#555">Platform access token (main platform + mobile app — treat it like a password):<br><code style="font-size:15px;letter-spacing:1px">${esc(platformToken)}</code></p>`
    : "";
  return `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto;color:#111">
  <h2 style="font-size:18px;margin:0 0 8px">You're invited to the AI Ops Console</h2>
  <p style="font-size:14px;line-height:1.5">Hi ${esc(name)}, you've been invited to the team's AI Operations Assistant.</p>
  <p style="margin:20px 0"><a href="${esc(link)}" style="background:#111;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">Sign in (one-time link)</a></p>
  <p style="font-size:12px;color:#888">This link can be used once and expires in ${Math.round(config.inviteTtlHours / 24)} days.</p>
  ${tokenBlock}
  <p style="font-size:12px;color:#888">If you weren't expecting this, ignore this email and tell the owner.</p>
</div>`;
}

/**
 * Approval executed (engine): creates the platform account, mints the
 * one-time console token, emails the link, and records the outcome — the
 * result JSON carries no token material.
 */
export async function runApprovedInvite(approvalId: string): Promise<
  | { ok: true; invite_id: string; name: string; role: string; email_sent: boolean; platform_account: "created" | "local_only" }
  | { ok: false; error: string }
> {
  const full = await queryOne<{
    payload: { invite_id?: string; name?: string; role?: string; level?: number | null; email?: string } | null;
  }>("SELECT payload FROM approvals WHERE id = $1", [approvalId]);
  const payload = full?.payload;
  if (!payload?.invite_id || !payload.name || !payload.role || !payload.email) {
    return { ok: false, error: "malformed payload" };
  }
  const invite = await getInvite(payload.invite_id);
  if (!invite) return { ok: false, error: "invite missing" };
  if (invite.status !== "pending") return { ok: false, error: `invite already ${invite.status}` };

  // 1. Account in the platform's admin system (server-side credential only).
  const member = await createPlatformMember({
    name: payload.name,
    role: payload.role === "admin" ? "admin" : "operator",
  });
  const platformUserId = member?.user.id ?? `invite:${invite.id}`;

  // 2. Local mirror row (the console signs in against this).
  const local = await queryOne<{ id: string }>(
    `INSERT INTO users (platform_user_id, name, platform_role, email, level, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (platform_user_id) DO UPDATE
       SET name = EXCLUDED.name, platform_role = EXCLUDED.platform_role, email = EXCLUDED.email
     RETURNING id`,
    [platformUserId, payload.name, payload.role, payload.email, payload.level ?? null],
  );
  if (!local) return { ok: false, error: "failed to create local user" };

  // 3. One-time console token: raw value goes only into the email below.
  const raw = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + config.inviteTtlHours * 3600_000);
  await query(
    `UPDATE invites
        SET status = 'invited', token_hash = $2, expires_at = $3,
            platform_user_id = $4, user_id = $5, updated_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [invite.id, hash(raw), expiresAt.toISOString(), platformUserId, local.id],
  );

  // 4. Email the link directly through Resend (never through the model).
  const link = `${config.publicUrl}/invite?token=${raw}`;
  const { sent } = await sendEmail({
    to: payload.email,
    subject: "You're invited to the AI Ops Console",
    html: inviteEmailHtml(payload.name, link, member?.token ?? null),
    text: inviteEmailText(payload.name, link, member?.token ?? null),
    kind: "invite",
    userId: local.id,
    refType: "invite",
    refId: invite.id,
  });
  const emailSent = sent;

  await audit({
    actorId: null,
    actorName: "AI Assistant",
    onBehalfOf: "AI Assistant, on behalf of the owner",
    action: "invite.execute",
    targetType: "invite",
    targetId: invite.id,
    inputs: { name: payload.name, role: payload.role, email: payload.email },
    result: "ok",
    detail: `platform:${member ? "created" : "local_only"} email:${emailSent ? "sent" : "failed"}`,
  });

  return {
    ok: true,
    invite_id: invite.id,
    name: payload.name,
    role: payload.role,
    email_sent: emailSent,
    platform_account: member ? "created" : "local_only",
  };
}

/** Approval rejected: the pending invite never becomes usable. */
export async function revokeInviteForApproval(approvalId: string): Promise<void> {
  const full = await queryOne<{ payload: { invite_id?: string } | null }>(
    "SELECT payload FROM approvals WHERE id = $1",
    [approvalId],
  );
  if (!full?.payload?.invite_id) return;
  await query(
    `UPDATE invites SET status = 'revoked', updated_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [full.payload.invite_id],
  );
}

/**
 * Accepts a one-time sign-in link: verifies hash + expiry + status, flips
 * the invite to accepted, seeds the checklist, and returns the session
 * token for the cookie. The raw token is consumed here and never echoed.
 */
export async function acceptInvite(
  rawToken: string,
): Promise<{ sessionToken: string; userId: string } | { error: string }> {
  const invite = await queryOne<InviteRow>(
    "SELECT * FROM invites WHERE token_hash = $1",
    [hash(rawToken)],
  );
  if (!invite) return { error: "invalid_invite" };
  if (invite.status === "accepted") return { error: "invite_already_used" };
  if (invite.status !== "invited") return { error: `invite_${invite.status}` };
  if (!invite.expires_at || new Date(invite.expires_at).getTime() < Date.now()) {
    await query(`UPDATE invites SET status = 'expired', updated_at = now() WHERE id = $1`, [invite.id]);
    return { error: "invite_expired" };
  }
  if (!invite.user_id) return { error: "invite_user_missing" };

  const { rows } = await query<{ id: string }>(
    `UPDATE invites SET status = 'accepted', accepted_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'invited'
      RETURNING id`,
    [invite.id],
  );
  if (rows.length === 0) return { error: "invite_already_used" };

  const sessionToken = await issueSession(invite.user_id);
  await ensureOnboardingTasks(invite.user_id);
  await audit({
    actorId: invite.user_id,
    actorName: invite.name,
    action: "invite.accept",
    targetType: "invite",
    targetId: invite.id,
    result: "ok",
    detail: "one-time sign-in link",
  });
  return { sessionToken, userId: invite.user_id };
}

/** Admin resend: rotates the token (old link dies) and re-emails. */
export async function resendInvite(
  inviteId: string,
): Promise<{ ok: boolean; error?: string }> {
  const invite = await getInvite(inviteId);
  if (!invite) return { ok: false, error: "not_found" };
  if (invite.status !== "invited") return { ok: false, error: `cannot_resend_${invite.status}` };
  if (!invite.user_id) return { ok: false, error: "invite_user_missing" };

  const raw = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + config.inviteTtlHours * 3600_000);
  await query(
    `UPDATE invites SET token_hash = $2, expires_at = $3, updated_at = now() WHERE id = $1`,
    [invite.id, hash(raw), expiresAt.toISOString()],
  );
  const link = `${config.publicUrl}/invite?token=${raw}`;
  await sendEmail({
    to: invite.email,
    subject: "Your sign-in link for the AI Ops Console (new)",
    html: inviteEmailHtml(invite.name, link, null),
    text: inviteEmailText(invite.name, link, null),
    kind: "invite",
    userId: invite.user_id,
    refType: "invite",
    refId: invite.id,
  });
  return { ok: true };
}

/** Admin revoke: an unaccepted invite stops working immediately. */
export async function revokeInvite(inviteId: string): Promise<{ ok: boolean; error?: string }> {
  const invite = await getInvite(inviteId);
  if (!invite) return { ok: false, error: "not_found" };
  if (invite.status === "accepted") return { ok: false, error: "already_accepted" };
  if (invite.status === "revoked") return { ok: true };
  // Keep the hash so acceptInvite can report invite_revoked (the status
  // gate already makes the link unusable).
  await query(
    `UPDATE invites SET status = 'revoked', updated_at = now() WHERE id = $1`,
    [inviteId],
  );
  return { ok: true };
}
