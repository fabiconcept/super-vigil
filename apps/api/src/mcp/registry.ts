import type { McpServerDto, McpToolDto, PlatformRole, Tier } from "@ai/shared";
import { query, queryOne } from "../db.js";
import { mcpRuntime, type ServerSpec } from "./runtime.js";

interface ServerRow {
  name: string;
  display_name: string | null;
  description: string | null;
  version: string;
  owner: string;
  status: McpServerDto["status"];
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  env_keys: string[];
  url: string | null;
  failure_count: number;
  last_health_at: Date | null;
  last_error: string | null;
  usage_guide: string | null;
  guide_generated_at: Date | null;
}

function toSpec(row: ServerRow): ServerSpec {
  return {
    name: row.name,
    command: row.command ?? "node",
    args: Array.isArray(row.args) ? row.args : [],
    envKeys: Array.isArray(row.env_keys) ? row.env_keys : [],
    url: row.url,
    transport: row.transport,
  };
}

/** Heuristic risk labels for newly discovered tools (registry rows win). */
export function inferRisk(toolName: string): { tier: Tier; kind: McpToolDto["risk_kind"]; role: PlatformRole } {
  const n = toolName.toLowerCase();
  if (/(delete|remove|drop|purge|destroy|revoke|reset)/.test(n)) {
    return { tier: 3, kind: "destructive", role: "admin" };
  }
  if (/(create|update|set|add|write|send|post|assign|edit|upsert|escalate|log_)/.test(n)) {
    return { tier: 2, kind: "write", role: "operator" };
  }
  if (/(admin|settings|users?|roles?|permissions?|flags?)/.test(n)) {
    return { tier: 2, kind: "write", role: "admin" };
  }
  return { tier: 0, kind: "read", role: "operator" };
}

export async function listServers(withTools = true): Promise<McpServerDto[]> {
  const { rows } = await query<ServerRow>(
    `SELECT name, display_name, description, version, owner, status, transport,
            command, args, env_keys, url, failure_count, last_health_at, last_error,
            usage_guide, guide_generated_at
       FROM mcp_servers ORDER BY name`,
  );
  if (!withTools) return rows.map(stripRow);
  const tools = await query<McpToolDto>(
    `SELECT id, server_name, tool_name, description, risk_tier, risk_kind, required_role, enabled
       FROM mcp_tools ORDER BY server_name, tool_name`,
  );
  const byServer = new Map<string, McpToolDto[]>();
  for (const t of tools.rows) {
    const list = byServer.get(t.server_name) ?? [];
    list.push(t);
    byServer.set(t.server_name, list);
  }
  return rows.map((r) => ({ ...stripRow(r), tools: byServer.get(r.name) ?? [] }));
}

function stripRow(row: ServerRow): McpServerDto {
  return {
    name: row.name,
    display_name: row.display_name,
    description: row.description,
    version: row.version,
    owner: row.owner,
    status: row.status,
    transport: row.transport,
    command: row.command,
    failure_count: row.failure_count,
    last_health_at: row.last_health_at ? new Date(row.last_health_at).toISOString() : null,
    last_error: row.last_error,
    usage_guide: row.usage_guide,
    guide_generated_at: row.guide_generated_at
      ? new Date(row.guide_generated_at).toISOString()
      : null,
  };
}

export async function getServer(name: string): Promise<ServerSpec | null> {
  const row = await queryOne<ServerRow>(
    `SELECT name, display_name, description, version, owner, status, transport,
            command, args, env_keys, url, failure_count, last_health_at, last_error
       FROM mcp_servers WHERE name = $1`,
    [name],
  );
  return row ? toSpec(row) : null;
}

/**
 * Connects to a server, lists its tools and upserts registry rows.
 * Existing labels are preserved; only new tools get heuristic defaults.
 */
export async function syncServerTools(name: string): Promise<number> {
  const spec = await getServer(name);
  if (!spec) throw new Error(`unknown MCP server: ${name}`);
  const actorId = null;
  const tools = await mcpRuntime.listTools(spec, actorId);
  let added = 0;
  for (const [toolName, def] of Object.entries(tools)) {
    const existing = await queryOne<{ id: string }>(
      "SELECT id FROM mcp_tools WHERE server_name = $1 AND tool_name = $2",
      [name, toolName],
    );
    const description = typeof def.description === "string" ? def.description.slice(0, 2000) : null;
    if (existing) {
      await query("UPDATE mcp_tools SET description = $3, updated_at = now() WHERE id = $1", [
        existing.id,
        description,
      ]);
      continue;
    }
    const risk = inferRisk(toolName);
    await query(
      `INSERT INTO mcp_tools (server_name, tool_name, description, risk_tier, risk_kind, required_role)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [name, toolName, description, risk.tier, risk.kind, risk.role],
    );
    added += 1;
  }
  await query(
    `UPDATE mcp_servers SET last_health_at = now(), last_error = NULL, failure_count = 0,
            updated_at = now() WHERE name = $1`,
    [name],
  );
  return added + Object.keys(tools).length;
}

/** Health check used by the worker (R6: auto-disable after repeated failures). */
export async function healthCheck(name: string): Promise<{ ok: boolean; error?: string }> {
  const spec = await getServer(name);
  if (!spec) return { ok: false, error: "unknown server" };
  const result = await mcpRuntime.health(spec);
  if (result.ok) {
    await query(
      `UPDATE mcp_servers SET last_health_at = now(), last_error = NULL, failure_count = 0,
              status = CASE WHEN status = 'error' THEN 'active' ELSE status END, updated_at = now()
       WHERE name = $1`,
      [name],
    );
  } else {
    const row = await queryOne<{ failure_count: number }>(
      "SELECT failure_count FROM mcp_servers WHERE name = $1",
      [name],
    );
    const failures = (row?.failure_count ?? 0) + 1;
    const status = failures >= 5 ? "disabled" : "error";
    await query(
      `UPDATE mcp_servers SET failure_count = $2, last_error = $3, status = $4, updated_at = now()
       WHERE name = $1`,
      [name, failures, result.error ?? null, status],
    );
    if (failures >= 5) await mcpRuntime.closeServer(name);
  }
  return result;
}
