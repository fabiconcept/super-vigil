import { randomBytes, createHash } from "node:crypto";
import {
  canApprove,
  riskLabelForTier,
  scrubValue,
  type ApprovalDto,
  type Identity,
  type Tier,
} from "@ai/shared";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { sendEmail } from "../email.js";
import { notify, notifyAdmins } from "../notifications.js";
import { getApprovalSettings } from "../settings.js";
import { config } from "../config.js";
import { executeMcpAction, requesterPlatformId } from "./execute.js";
import { activateWorker, deleteWorker } from "../scheduling/workers.js";
import { revokeInviteForApproval, runApprovedInvite } from "../onboarding/invites.js";
import { performMerge } from "../code/perform.js";

export interface CreateApprovalInput {
  requester: Identity;
  tier: Tier;
  actionType: string;
  payload: unknown;
  previewTitle: string;
  previewBody: string;
  threadId?: string | null;
}

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");

export async function createApproval(input: CreateApprovalInput): Promise<ApprovalDto> {
  const token = randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + 72 * 3600_000);
  const riskLabel = riskLabelForTier(input.tier);
  const { rows } = await query<{ id: string }>(
    `INSERT INTO approvals
       (requester_id, thread_id, tier, action_type, payload, preview_title, preview_body,
        risk_label, approval_token_hash, token_expires_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)
     RETURNING id`,
    [
      input.requester.userId,
      input.threadId ?? null,
      input.tier,
      input.actionType,
      JSON.stringify(scrubValue(input.payload)),
      input.previewTitle,
      input.previewBody,
      riskLabel,
      hash(token),
      expires.toISOString(),
    ],
  );
  const id = rows[0]!.id;

  await audit({
    actorId: input.requester.userId,
    actorName: input.requester.name,
    onBehalfOf: `AI Assistant, on behalf of ${input.requester.name}`,
    action: "approval.create",
    targetType: "approval",
    targetId: id,
    inputs: { tier: input.tier, action_type: input.actionType, payload: input.payload },
    result: "pending",
    threadId: input.threadId ?? null,
  });

  const settings = await getApprovalSettings();
  const approverOwnerOnly = input.tier >= 3;
  await notifyAdmins(
    {
      kind: "approval",
      title: `Approval needed: ${input.previewTitle}`,
      body: `${riskLabel} risk — requested by ${input.requester.name}.`,
      severity: input.tier >= 3 ? "warn" : "info",
      refType: "approval",
      refId: id,
    },
    { ownerOnly: approverOwnerOnly },
  );

  // Email links (best effort — only approvers with a known address).
  const approvers = await query<{ id: string; name: string; email: string | null; is_owner: boolean }>(
    approverOwnerOnly
      ? "SELECT id, name, email, is_owner FROM users WHERE is_owner"
      : "SELECT id, name, email, is_owner FROM users WHERE platform_role = 'admin'",
  );
  const canDecide = settings.tier3_approvers;
  for (const approver of approvers.rows) {
    if (!approver.email) continue;
    if (
      input.tier >= 3 &&
      !(approver.is_owner || (approver.id && canDecide.includes("highest-level-admin")))
    ) {
      continue;
    }
    const link = `${config.publicUrl}/approvals?token=${token}&id=${id}`;
    await sendEmail({
      to: approver.email,
      subject: `[${riskLabel}] Approval needed: ${input.previewTitle}`,
      kind: "approval",
      userId: approver.id,
      refType: "approval",
      refId: id,
      text: `${input.previewBody}\n\nRisk: ${riskLabel}\nRequested by: ${input.requester.name}\n\nApprove or reject: ${link}\n\nThis link expires in 72 hours.`,
      html: plainHtml(input.previewTitle, input.previewBody, riskLabel, input.requester.name, link),
    });
  }

  const row = await getApprovalRow(id);
  return row!;
}

function plainHtml(title: string, body: string, risk: string, requester: string, link: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto;color:#111">
  <h2 style="font-size:18px;margin:0 0 8px">${esc(title)}</h2>
  <p style="white-space:pre-wrap;font-size:14px;line-height:1.5">${esc(body)}</p>
  <p style="font-size:13px;color:#555">Risk level: <strong>${esc(risk)}</strong> · Requested by: ${esc(requester)}</p>
  <p style="margin:20px 0"><a href="${link}" style="background:#111;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">Review and decide</a></p>
  <p style="font-size:12px;color:#888">This link expires in 72 hours. Nothing has been changed yet.</p>
</div>`;
}

interface ApprovalRow {
  id: string;
  created_at: Date;
  decided_at: Date | null;
  requester_id: string;
  requester_name: string | null;
  thread_id: string | null;
  tier: Tier;
  action_type: string;
  preview_title: string;
  preview_body: string;
  risk_label: ApprovalDto["risk_label"];
  status: ApprovalDto["status"];
  approver_id: string | null;
  approver_name: string | null;
  decision_note: string | null;
  token_expires_at: Date | null;
  result: unknown;
  error: string | null;
}

const APPROVAL_SELECT = `
  SELECT a.id, a.created_at, a.decided_at, a.requester_id, u.name AS requester_name,
         a.thread_id, a.tier, a.action_type, a.preview_title, a.preview_body,
         a.risk_label, a.status, a.approver_id, au.name AS approver_name,
         a.decision_note, a.token_expires_at, a.result, a.error
    FROM approvals a
    LEFT JOIN users u ON u.id = a.requester_id
    LEFT JOIN users au ON au.id = a.approver_id`;

async function getApprovalRow(id: string): Promise<ApprovalDto | null> {
  const row = await queryOne<ApprovalRow>(`${APPROVAL_SELECT} WHERE a.id = $1`, [id]);
  return row ? toDto(row) : null;
}

function iso(d: Date | null): string | null {
  return d ? new Date(d).toISOString() : null;
}

function toDto(row: ApprovalRow): ApprovalDto {
  return {
    id: row.id,
    created_at: new Date(row.created_at).toISOString(),
    decided_at: iso(row.decided_at),
    requester_id: row.requester_id,
    requester_name: row.requester_name ?? undefined,
    thread_id: row.thread_id,
    tier: row.tier,
    action_type: row.action_type,
    preview_title: row.preview_title,
    preview_body: row.preview_body,
    risk_label: row.risk_label,
    status: row.status,
    approver_id: row.approver_id,
    approver_name: row.approver_name ?? undefined,
    decision_note: row.decision_note,
    token_expires_at: iso(row.token_expires_at),
    result: row.result,
    error: row.error,
  };
}

export async function listApprovals(
  identity: Identity,
  opts: { status?: string; limit?: number } = {},
): Promise<ApprovalDto[]> {
  const params: unknown[] = [];
  let where = "";
  if (opts.status) {
    params.push(opts.status);
    where = `WHERE a.status = $${params.length}`;
  }
  params.push(opts.limit ?? 50);
  const { rows } = await query<ApprovalRow>(
    `${APPROVAL_SELECT} ${where} ORDER BY a.created_at DESC LIMIT $${params.length}`,
    params,
  );
  const settings = await getApprovalSettings();
  return rows.map((r) => ({
    ...toDto(r),
    can_decide:
      r.status === "pending" && canApprove(identity, r.tier, settings, r.requester_id),
  }));
}

export async function getApproval(
  id: string,
  identity: Identity,
): Promise<ApprovalDto | null> {
  const dto = await getApprovalRow(id);
  if (!dto) return null;
  const settings = await getApprovalSettings();
  return {
    ...dto,
    can_decide:
      dto.status === "pending" && canApprove(identity, dto.tier, settings, dto.requester_id),
  };
}

export async function verifyApprovalToken(
  id: string,
  token: string,
): Promise<ApprovalDto | null> {
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM approvals
      WHERE id = $1 AND approval_token_hash = $2
        AND token_expires_at > now() AND status = 'pending'`,
    [id, hash(token)],
  );
  if (!row) return null;
  return getApprovalRow(id);
}

export type Decision = "approved" | "rejected";

/** Decides an approval; approved MCP actions execute immediately. */
export async function decideApproval(
  id: string,
  identity: Identity,
  decision: Decision,
  note?: string,
): Promise<{ approval: ApprovalDto | null; error?: string }> {
  const current = await getApprovalRow(id);
  if (!current) return { approval: null, error: "not_found" };
  if (current.status !== "pending") return { approval: null, error: "already_decided" };

  const settings = await getApprovalSettings();
  // Owner self-approval is allowed for invites only: FR-28 is owner-initiated
  // ("add Sarah as an operator") and there may be no second approver.
  const canDecide =
    canApprove(identity, current.tier, settings, current.requester_id) ||
    (current.action_type === "user.invite" && identity.isOwner);
  if (!canDecide) {
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "approval.decide",
      targetType: "approval",
      targetId: id,
      result: "blocked",
      detail: "approver not permitted for this tier",
    });
    return { approval: null, error: "forbidden" };
  }

  const { rows } = await query<{ status: string }>(
    `UPDATE approvals
        SET status = $2, decided_at = now(), approver_id = $3, decision_note = $4
      WHERE id = $1 AND status = 'pending'
      RETURNING status`,
    [id, decision, identity.userId, note ?? null],
  );
  if (rows.length === 0) return { approval: null, error: "already_decided" };

  await audit({
    actorId: identity.userId,
    actorName: identity.name,
    action: "approval.decide",
    targetType: "approval",
    targetId: id,
    inputs: { decision, note },
    beforeValues: { status: "pending" },
    result: "ok",
  });

  let approval = await getApprovalRow(id);

  if (decision === "approved" && current.action_type === "mcp_tool") {
    approval = await runApprovedAction(current, identity);
  }
  if (decision === "approved" && current.action_type === "worker.create") {
    approval = await runApprovedWorker(current);
  }
  if (decision === "rejected" && current.action_type === "worker.create") {
    await rejectWorkerProposal(id);
  }
  if (decision === "approved" && current.action_type === "user.invite") {
    approval = await runApprovedInviteAction(current);
  }
  if (decision === "rejected" && current.action_type === "user.invite") {
    await revokeInviteForApproval(id);
  }
  if (decision === "approved" && current.action_type === "git.merge") {
    approval = await runApprovedMerge(current, identity);
  }

  await notify({
    userId: current.requester_id,
    kind: "approval",
    title:
      decision === "approved"
        ? `Approved: ${current.preview_title}`
        : `Rejected: ${current.preview_title}`,
    body: note ? `Note from ${identity.name}: ${note}` : `Decided by ${identity.name}.`,
    severity: decision === "approved" ? "info" : "warn",
    refType: "approval",
    refId: id,
  });

  return { approval };
}

async function runApprovedAction(
  current: ApprovalDto,
  approver: Identity,
): Promise<ApprovalDto | null> {
  // Payload is not part of APPROVAL_SELECT — re-read it.
  const full = await queryOne<{
    payload: { server?: string; tool?: string; args?: Record<string, unknown> } | null;
  }>("SELECT payload FROM approvals WHERE id = $1", [current.id]);
  const action = full?.payload;
  if (!action?.server || !action?.tool) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      "malformed payload",
    ]);
    return getApprovalRow(current.id);
  }

  try {
    // Execute on behalf of the requester — they asked for it; the approver only unlocked it.
    const result = await executeMcpAction({
      server: action.server,
      tool: action.tool,
      args: action.args ?? {},
      actorPlatformUserId: await requesterPlatformId(current.requester_id),
      onBehalfOf: current.requester_id,
      threadId: current.thread_id,
      approvalId: current.id,
      approver,
    });
    await query(
      `UPDATE approvals SET status = 'executed', result = $2::jsonb WHERE id = $1`,
      [current.id, JSON.stringify(scrubValue(result))],
    );
  } catch (err) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      String(err).slice(0, 1000),
    ]);
  }
  return getApprovalRow(current.id);
}

/** Owner approved an R2 worker proposal: activate it (still dry-run, R4). */
async function runApprovedWorker(current: ApprovalDto): Promise<ApprovalDto | null> {
  const full = await queryOne<{ payload: { worker_id?: string } | null }>(
    "SELECT payload FROM approvals WHERE id = $1",
    [current.id],
  );
  const workerId = full?.payload?.worker_id;
  if (!workerId) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      "malformed payload",
    ]);
    return getApprovalRow(current.id);
  }
  const worker = await activateWorker(workerId);
  if (!worker) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      "worker missing",
    ]);
    return getApprovalRow(current.id);
  }
  await query(
    `UPDATE approvals SET status = 'executed', result = $2::jsonb WHERE id = $1`,
    [
      current.id,
      JSON.stringify(scrubValue({ worker_id: worker.id, status: worker.status, dry_run: worker.dry_run })),
    ],
  );
  return getApprovalRow(current.id);
}

/** A rejected proposal retires the worker (nothing was ever scheduled). */
async function rejectWorkerProposal(approvalId: string): Promise<void> {
  const full = await queryOne<{ payload: { worker_id?: string } | null }>(
    "SELECT payload FROM approvals WHERE id = $1",
    [approvalId],
  );
  if (full?.payload?.worker_id) await deleteWorker(full.payload.worker_id);
}

/**
 * Owner approved a merge (tier 4, T5.3): performMerge re-checks the kill
 * switch and the run state at execution time — approval never bypasses them.
 */
async function runApprovedMerge(
  current: ApprovalDto,
  approver: Identity,
): Promise<ApprovalDto | null> {
  const full = await queryOne<{ payload: { run_id?: string } | null }>(
    "SELECT payload FROM approvals WHERE id = $1",
    [current.id],
  );
  const runId = full?.payload?.run_id;
  if (!runId) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      "malformed payload",
    ]);
    return getApprovalRow(current.id);
  }
  const res = await performMerge(
    runId,
    { userId: approver.userId, name: approver.name },
    "approval",
  );
  if (!res.ok) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      res.error,
    ]);
    return getApprovalRow(current.id);
  }
  await query(`UPDATE approvals SET status = 'executed', result = $2::jsonb WHERE id = $1`, [
    current.id,
    JSON.stringify(scrubValue({ run_id: runId, merged_via: res.merged_via })),
  ]);
  return getApprovalRow(current.id);
}

/**
 * Owner approved an invite (FR-28): create the account, mint and email the
 * one-time link server-side. The stored result never carries token material.
 */
async function runApprovedInviteAction(current: ApprovalDto): Promise<ApprovalDto | null> {
  const result = await runApprovedInvite(current.id);
  if (!result.ok) {
    await query("UPDATE approvals SET status = 'failed', error = $2 WHERE id = $1", [
      current.id,
      result.error,
    ]);
    return getApprovalRow(current.id);
  }
  const { ok: _ok, ...safe } = result;
  await query(`UPDATE approvals SET status = 'executed', result = $2::jsonb WHERE id = $1`, [
    current.id,
    JSON.stringify(scrubValue(safe)),
  ]);
  return getApprovalRow(current.id);
}

/** Worker job: expire stale pending approvals (PRD: links expire). */
export async function expirePendingApprovals(): Promise<number> {
  const { rows } = await query<{ id: string; requester_id: string; preview_title: string }>(
    `UPDATE approvals SET status = 'expired', decided_at = now()
      WHERE status = 'pending' AND token_expires_at < now()
      RETURNING id, requester_id, preview_title`,
  );
  for (const row of rows) {
    await notify({
      userId: row.requester_id,
      kind: "approval",
      title: `Expired: ${row.preview_title}`,
      body: "The approval request expired without a decision.",
      severity: "warn",
      refType: "approval",
      refId: row.id,
    });
  }
  return rows.length;
}
