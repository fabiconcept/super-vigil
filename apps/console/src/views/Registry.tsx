import { useCallback, useEffect, useState } from "react";
import type { Identity, McpServerDto } from "@ai/shared";
import { api, post, patch, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, riskTone } from "../components/ui";

export function Registry({ user }: { user: Identity }) {
  const [servers, setServers] = useState<McpServerDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const isAdmin = user.platformRole === "admin";

  const load = useCallback(() => {
    api<{ servers: McpServerDto[] }>("/api/mcp/servers")
      .then((r) => setServers(r.servers))
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(load, [load]);

  const act = async (name: string, action: "sync" | "health") => {
    setBusy(name + action);
    setError(null);
    try {
      await post(`/api/mcp/servers/${encodeURIComponent(name)}/${action}`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const toggleTool = async (toolId: string, enabled: boolean) => {
    try {
      await patch(`/api/mcp/tools/${toolId}`, { enabled });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const generateGuide = async (name: string) => {
    setBusy(name + "guide");
    setError(null);
    try {
      await post(`/api/mcp/servers/${encodeURIComponent(name)}/guide`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!servers) return <div className="p-6"><Spinner /></div>;
  if (servers.length === 0)
    return (
      <div className="p-6">
        <Empty>
          No MCP servers registered yet. Add the platform server from{" "}
          <span className="font-mono">mcp_catalog</span>, then sync it here.
        </Empty>
      </div>
    );

  return (
    <div className="h-full space-y-4 overflow-y-auto p-6">
      {servers.map((server) => (
        <Card key={server.name} className="overflow-hidden">
          <div className="flex items-center gap-3 border-b border-zinc-800 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-zinc-100">
                  {server.display_name ?? server.name}
                </span>
                <span className="font-mono text-[11px] text-zinc-600">v{server.version}</span>
                <Badge
                  tone={
                    server.status === "active"
                      ? "green"
                      : server.status === "error"
                        ? "red"
                        : server.status === "disabled"
                          ? "zinc"
                          : "amber"
                  }
                >
                  {server.status}
                </Badge>
                {server.failure_count > 0 && (
                  <Badge tone="amber">{server.failure_count} failures</Badge>
                )}
              </div>
              <div className="truncate text-xs text-zinc-500">{server.description}</div>
              {server.last_error && (
                <div className="truncate text-[11px] text-red-400">{server.last_error}</div>
              )}
            </div>
            <span className="text-[11px] text-zinc-600">
              health {server.last_health_at ? timeAgo(server.last_health_at) : "never"}
            </span>
            <div className="flex gap-1.5">
              <Btn
                className="!px-2 !py-1 !text-xs"
                tone="zinc"
                disabled={busy !== null || !isAdmin}
                onClick={() => void generateGuide(server.name)}
              >
                {busy === server.name + "guide" ? "…" : server.usage_guide ? "Regenerate guide" : "Generate guide"}
              </Btn>
              <Btn
                className="!px-2 !py-1 !text-xs"
                disabled={busy !== null || !isAdmin}
                onClick={() => void act(server.name, "health")}
              >
                {busy === server.name + "health" ? "…" : "Health"}
              </Btn>
              <Btn
                className="!px-2 !py-1 !text-xs"
                tone="blue"
                disabled={busy !== null || !isAdmin}
                onClick={() => void act(server.name, "sync")}
              >
                {busy === server.name + "sync" ? "…" : "Sync tools"}
              </Btn>
            </div>
          </div>

          {server.usage_guide && (
            <details className="border-b border-zinc-800/60 px-4 py-2">
              <summary className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-300">
                Usage guide (shown to the team)
              </summary>
              <pre className="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-zinc-400">
                {server.usage_guide}
              </pre>
            </details>
          )}

          <table className="w-full text-left text-xs">
            <thead className="text-[11px] uppercase tracking-wide text-zinc-600">
              <tr className="border-b border-zinc-800/60">
                <th className="px-4 py-1.5 font-medium">Tool</th>
                <th className="px-2 py-1.5 font-medium">Risk</th>
                <th className="px-2 py-1.5 font-medium">Required role</th>
                <th className="px-2 py-1.5 font-medium">Enabled</th>
                <th className="px-2 py-1.5 font-medium">Description</th>
              </tr>
            </thead>
            <tbody>
              {(server.tools ?? []).map((tool) => (
                <tr key={tool.id} className="border-b border-zinc-800/30 text-zinc-400">
                  <td className="px-4 py-1.5 font-mono text-zinc-200">{tool.tool_name}</td>
                  <td className="px-2 py-1.5">
                    <Badge tone={riskTone(tool.risk_tier)}>T{tool.risk_tier}</Badge>
                  </td>
                  <td className="px-2 py-1.5">{tool.required_role}</td>
                  <td className="px-2 py-1.5">
                    <input
                      type="checkbox"
                      checked={tool.enabled}
                      disabled={!isAdmin}
                      onChange={(e) => void toggleTool(tool.id, e.target.checked)}
                      className="accent-emerald-600"
                    />
                  </td>
                  <td className="max-w-md truncate px-2 py-1.5 text-zinc-600">
                    {tool.description ?? "—"}
                  </td>
                </tr>
              ))}
              {(server.tools ?? []).length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-3 text-zinc-600">
                    No tools synced yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      ))}
    </div>
  );
}
