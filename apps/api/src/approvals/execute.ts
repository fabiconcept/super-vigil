import { scrub, scrubValue, type Identity } from "@ai/shared";
import { audit } from "../audit.js";
import { config } from "../config.js";
import { queryOne } from "../db.js";
import { getServer } from "../mcp/registry.js";
import { mcpRuntime } from "../mcp/runtime.js";
import { completeOnboardingTask } from "../onboarding/checklist.js";

export interface McpActionInput {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** Platform user id of the actor, resolved server-side (never from the model). */
  actorPlatformUserId: string | null;
  onBehalfOf: string;
  threadId?: string | null;
  approvalId?: string | null;
  approver?: Identity;
}

/**
 * Executes an MCP tool with audit + scrubbing. Used by both the live chat
 * path (tier 0/1) and approved actions (tier 2/3 after a decision).
 */
export async function executeMcpAction(input: McpActionInput): Promise<unknown> {
  const spec = await getServer(input.server);
  if (!spec) throw new Error(`unknown MCP server: ${input.server}`);

  const result = await mcpRuntime.callTool(
    spec,
    input.actorPlatformUserId,
    input.tool,
    input.args,
  );

  await audit({
    actorId: input.approver?.userId ?? input.onBehalfOf,
    actorName: input.approver?.name ?? undefined,
    onBehalfOf: `AI Assistant, on behalf of ${input.onBehalfOf}`,
    action: "mcp.tool.call",
    targetType: "mcp_tool",
    targetId: `${input.server}/${input.tool}`,
    inputs: { args: input.args },
    result: "ok",
    threadId: input.threadId ?? null,
    detail: input.approvalId ? `approval:${input.approvalId}` : undefined,
  });
  // FR-29: one real platform lookup completes the starter task.
  void completeOnboardingTask(input.onBehalfOf, "platform_task");

  return scrubValue(result);
}

/** Truncates bulky tool output for the model; the full copy stays in messages. */
export function truncateForModel(value: unknown): { text: string; truncated: boolean } {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const scrubbed = scrub(text ?? "");
  if (scrubbed.length <= config.toolResultMaxChars) {
    return { text: scrubbed, truncated: false };
  }
  return {
    text:
      scrubbed.slice(0, config.toolResultMaxChars) +
      `\n…[truncated ${scrubbed.length - config.toolResultMaxChars} chars — full result saved to the thread archive]`,
    truncated: true,
  };
}

export async function requesterPlatformId(onBehalfOf: string): Promise<string | null> {
  const row = await queryOne<{ platform_user_id: string | null }>(
    "SELECT platform_user_id FROM users WHERE id = $1",
    [onBehalfOf],
  );
  return row?.platform_user_id ?? null;
}
