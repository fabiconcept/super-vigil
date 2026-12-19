import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface ServerSpec {
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  url?: string | null;
  transport: "stdio" | "http";
}

interface Cached {
  client: MCPClient;
  actorKey: string;
  at: number;
}

const IDLE_MS = 5 * 60_000;
const MAX_CLIENTS = 12;

/**
 * MCP runtime: spawns each server as its own least-privilege process.
 * Clients are keyed by (server, actor) so actions run "on behalf of" the
 * requesting person — MCP_ACTOR_ID is resolved by the server, never chosen
 * by the model (PRD T0.4).
 */
class McpRuntime {
  private clients = new Map<string, Cached>();

  private key(server: string, actorId: string | null): string {
    return `${server}::${actorId ?? "system"}`;
  }

  async ensure(server: ServerSpec, actorId: string | null): Promise<MCPClient> {
    const key = this.key(server.name, actorId);
    const hit = this.clients.get(key);
    if (hit && Date.now() - hit.at < IDLE_MS) {
      hit.at = Date.now();
      return hit.client;
    }
    if (hit) {
      await this.closeKey(key);
    }

    if (server.transport === "http") {
      if (!server.url) throw new Error(`MCP server ${server.name} has no url`);
      const client = await createMCPClient({
        transport: { type: "http", url: server.url },
      });
      this.remember(key, client, actorId);
      return client;
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    for (const k of server.envKeys) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    if (actorId) env.MCP_ACTOR_ID = actorId;

    const client = await createMCPClient({
      transport: new StdioClientTransport({
        command: server.command,
        args: server.args,
        env,
      }),
    });
    this.remember(key, client, actorId);
    return client;
  }

  private async remember(key: string, client: MCPClient, actorId: string | null): Promise<void> {
    if (this.clients.size >= MAX_CLIENTS) {
      // Evict the least recently used client.
      let oldest: string | null = null;
      let oldestAt = Infinity;
      for (const [k, v] of this.clients) {
        if (v.at < oldestAt) {
          oldestAt = v.at;
          oldest = k;
        }
      }
      if (oldest) await this.closeKey(oldest);
    }
    this.clients.set(key, { client, actorKey: actorId ?? "system", at: Date.now() });
  }

  async listTools(server: ServerSpec, actorId: string | null): Promise<Awaited<ReturnType<MCPClient["tools"]>>> {
    const client = await this.ensure(server, actorId);
    return client.tools();
  }

  async callTool(
    server: ServerSpec,
    actorId: string | null,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const client = await this.ensure(server, actorId);
    return client.callTool({ name: toolName, arguments: args });
  }

  async health(server: ServerSpec): Promise<{ ok: boolean; error?: string }> {
    try {
      const client = await this.ensure(server, null);
      await client.tools();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err).slice(0, 500) };
    }
  }

  private async closeKey(key: string): Promise<void> {
    const hit = this.clients.get(key);
    if (!hit) return;
    this.clients.delete(key);
    try {
      await hit.client.close();
    } catch {
      /* process may already be gone */
    }
  }

  async closeServer(name: string): Promise<void> {
    for (const key of [...this.clients.keys()]) {
      if (key.startsWith(`${name}::`)) await this.closeKey(key);
    }
  }

  async closeAll(): Promise<void> {
    for (const key of [...this.clients.keys()]) {
      await this.closeKey(key);
    }
  }
}

export const mcpRuntime = new McpRuntime();
