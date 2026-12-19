import {
  canRequestTier,
  hasRequiredRole,
  riskLabelForTier,
  scrub,
  type Identity,
  type SseEvent,
  type Tier,
} from "@ai/shared";
import { audit } from "../audit.js";
import { isKillSwitchOn } from "../killswitch.js";
import { createApproval } from "../approvals/engine.js";
import { executeMcpAction, requesterPlatformId, truncateForModel } from "../approvals/execute.js";

export interface ToolMeta {
  server: string;
  tool: string;
  description: string | null;
  risk_tier: Tier;
  risk_kind: "read" | "write" | "destructive";
  required_role: "operator" | "admin";
}

function humanize(tool: string): string {
  return tool
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
}

function describeArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === null || v === undefined) continue;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    if (s.length > 120) continue;
    parts.push(`${k}: ${s}`);
  }
  return parts.slice(0, 8).join("\n");
}

export interface GatedExecuteOpts {
  identity: Identity;
  threadId: string | null;
  meta: ToolMeta;
  args: Record<string, unknown>;
  emit: (event: SseEvent) => void;
}

/**
 * Runs one MCP tool through the autonomy tiers (PRD §8):
 * tier 0/1 run now; tier 2/3 pause as an approval; tier 4 waits for the
 * code phase; tier 5 never runs. Kill switch and role checks come first.
 * Returns the value handed back to the model.
 */
export async function gatedToolExecute(opts: GatedExecuteOpts): Promise<unknown> {
  const { identity, meta, args, emit, threadId } = opts;
  const tier = meta.risk_tier;

  const blocked = async (reason: string, detail: string): Promise<unknown> => {
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "mcp.tool.call",
      targetType: "mcp_tool",
      targetId: `${meta.server}/${meta.tool}`,
      inputs: { args },
      result: "blocked",
      detail,
      threadId,
    });
    emit({ type: "blocked", reason });
    return { status: "blocked", reason, detail };
  };

  if (await isKillSwitchOn()) {
    return blocked(
      "The kill switch is on — all AI actions are paused.",
      "kill_switch",
    );
  }
  if (!hasRequiredRole(identity, meta.required_role)) {
    return blocked(
      `This action needs admin access in the platform; you are signed in as ${identity.platformRole}.`,
      "role_denied",
    );
  }
  if (!canRequestTier(identity, tier)) {
    return blocked("This action is not allowed for your role.", "tier_denied");
  }
  if (tier >= 4) {
    return blocked(
      tier === 5
        ? "This action is never allowed."
        : "Code changes are handled by the Code agent (arrives in a later phase).",
      `tier_${tier}`,
    );
  }

  // Tier 0/1: run now.
  if (tier <= 1) {
    emit({ type: "tool_call", server: meta.server, tool: meta.tool, args, risk_tier: tier });
    const actorPlatformUserId = await requesterPlatformId(identity.userId);
    const raw = await executeMcpAction({
      server: meta.server,
      tool: meta.tool,
      args,
      actorPlatformUserId,
      onBehalfOf: identity.userId,
      threadId,
    });
    const { text, truncated } = truncateForModel(raw);
    emit({ type: "tool_result", server: meta.server, tool: meta.tool, result: text, truncated });
    return text;
  }

  // Tier 2/3: pause for approval.
  const title = `${humanize(meta.tool)} — ${meta.server}`;
  const argText = describeArgs(args);
  const body =
    `The assistant wants to run “${humanize(meta.tool)}” on ${meta.server} for you.\n\n` +
    (argText ? `Details:\n${argText}\n\n` : "") +
    `Risk level: ${riskLabelForTier(tier)} (${meta.risk_kind}).\n` +
    `Nothing has been changed yet. An admin approves or rejects this; once approved it runs on your behalf.`;

  const approval = await createApproval({
    requester: identity,
    tier,
    actionType: "mcp_tool",
    payload: { server: meta.server, tool: meta.tool, args: scrubArgs(args) },
    previewTitle: title,
    previewBody: body,
    threadId,
  });

  emit({
    type: "approval_needed",
    approval_id: approval.id,
    title,
    body,
    risk_label: approval.risk_label,
    tier,
  });

  return {
    status: "approval_pending",
    approval_id: approval.id,
    message: `Approval requested (id ${approval.id}, risk ${approval.risk_label}). Nothing has changed yet. Tell the person it is waiting for approval and where to find it (Approvals inbox).`,
  };
}

function scrubArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === "string" ? scrub(v) : v;
  }
  return out;
}
