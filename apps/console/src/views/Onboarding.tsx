import { useCallback, useEffect, useState } from "react";
import type { Identity, McpServerDto } from "@ai/shared";
import { api, post, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner } from "../components/ui";

interface OnboardingTask {
  key: string;
  title: string;
  detail: string;
  status: string;
  completed_at: string | null;
}

interface MeStatus {
  tasks: OnboardingTask[];
  done: number;
  total: number;
  next: { key: string; title: string; detail: string } | null;
  role: string;
}

interface Invite {
  id: string;
  name: string;
  role: string;
  email: string;
  status: string;
  created_at: string;
  accepted_at: string | null;
}

interface Member {
  user_id: string;
  name: string;
  platform_role: string;
  done: number;
  total: number;
  first_task_minutes: number | null;
  last_activity: string | null;
}

interface Dashboard {
  invites: Invite[];
  members: Member[];
  metrics: {
    invited: number;
    accepted: number;
    stuck: number;
    avg_minutes_to_first_task: number | null;
  };
}

const INVITE_TONE: Record<string, "green" | "amber" | "red" | "zinc" | "blue"> = {
  accepted: "green",
  invited: "blue",
  pending: "amber",
  revoked: "red",
  expired: "zinc",
};

export function Onboarding({ user }: { user: Identity }) {
  const isAdmin = user.platformRole === "admin";
  const [me, setMe] = useState<MeStatus | null>(null);
  const [servers, setServers] = useState<McpServerDto[] | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<MeStatus>("/api/onboarding/me")
      .then(setMe)
      .catch((err) => setError(String(err)));
    api<{ servers: McpServerDto[] }>("/api/mcp/servers")
      .then((r) => setServers(r.servers.filter((s) => s.status === "active")))
      .catch(() => setServers([]));
    if (isAdmin) {
      api<Dashboard>("/api/onboarding/dashboard")
        .then(setDashboard)
        .catch(() => setDashboard(null));
    }
  }, [isAdmin]);

  useEffect(() => {
    load();
  }, [load]);

  const complete = async (key: string) => {
    setBusy(true);
    setError(null);
    try {
      await post(`/api/onboarding/tasks/${key}/complete`, {});
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const inviteAction = async (id: string, action: "resend" | "revoke") => {
    setBusy(true);
    setError(null);
    try {
      if (action === "resend") await post(`/api/invites/${id}/resend`, {});
      else await api(`/api/invites/${id}`, { method: "DELETE" });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!me) return <div className="p-6"><Spinner /></div>;

  const pct = me.total > 0 ? Math.round((me.done / me.total) * 100) : 0;

  return (
    <div className="h-full overflow-y-auto p-6">
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

      {/* FR-29/FR-30: the member's own starter checklist */}
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="text-sm font-semibold">Your starter checklist</h2>
        {me.total > 0 && (
          <span className="text-xs text-zinc-500">
            {me.done} of {me.total} done
          </span>
        )}
      </div>
      {me.total === 0 ? (
        <Card className="mb-6 p-4 text-sm text-zinc-500">
          No starter checklist for this account — checklists are created when you join through an invite link.
        </Card>
      ) : (
        <Card className="mb-6 p-4">
          <div className="mb-4 h-2 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="space-y-2">
            {me.tasks.map((t) => {
              const done = t.status === "done";
              return (
                <div
                  key={t.key}
                  className={`flex items-center gap-3 rounded-md border px-3 py-2 ${
                    done ? "border-emerald-900/60 bg-emerald-950/30" : "border-zinc-800"
                  }`}
                >
                  <span
                    className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] ${
                      done ? "bg-emerald-600 text-white" : "border border-zinc-600 text-zinc-600"
                    }`}
                  >
                    {done ? "✓" : ""}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={`text-sm ${done ? "text-zinc-500 line-through" : "text-zinc-200"}`}>
                      {t.title}
                    </div>
                    {!done && <div className="text-xs text-zinc-500">{t.detail}</div>}
                  </div>
                  {done ? (
                    <span className="text-[11px] text-zinc-600">
                      {t.completed_at ? timeAgo(t.completed_at) : ""}
                    </span>
                  ) : (
                    <Btn
                      className="!px-2 !py-1 !text-xs"
                      tone="zinc"
                      disabled={busy}
                      onClick={() => void complete(t.key)}
                    >
                      I did this
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
          {me.next && (
            <div className="mt-3 text-xs text-zinc-500">
              Next up: <span className="text-zinc-300">{me.next.title}</span> — ask the assistant in chat, it will walk you through it.
            </div>
          )}
        </Card>
      )}

      {/* FR-9 / T4.3: plain-language per-MCP guides for the team */}
      <h2 className="mb-2 text-sm font-semibold">Platform guides</h2>
      <div className="mb-6 space-y-2">
        {(servers ?? []).length === 0 && (
          <Card className="p-4 text-sm text-zinc-500">
            No active MCP connections yet — guides appear once a server is connected.
          </Card>
        )}
        {(servers ?? []).map((s) => (
          <Card key={s.name} className="px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-zinc-200">{s.display_name ?? s.name}</span>
              {s.usage_guide ? (
                <span className="text-[11px] text-zinc-600">
                  guide {s.guide_generated_at ? timeAgo(s.guide_generated_at) : ""}
                </span>
              ) : (
                <span className="text-[11px] text-zinc-600">no guide yet</span>
              )}
            </div>
            {s.usage_guide ? (
              <details className="mt-1">
                <summary className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-300">
                  How to use it in chat
                </summary>
                <pre className="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-zinc-400">
                  {s.usage_guide}
                </pre>
              </details>
            ) : (
              <div className="mt-1 text-xs text-zinc-600">
                {isAdmin
                  ? "Generate one from the MCP Registry (admin)."
                  : "An admin can generate this from the MCP Registry."}
              </div>
            )}
          </Card>
        ))}
      </div>

      {/* FR-30: owner/admin dashboard */}
      {isAdmin && dashboard && (
        <>
          <h2 className="mb-2 text-sm font-semibold">Team onboarding</h2>
          <div className="mb-4 grid gap-3 sm:grid-cols-4">
            <Card className="p-3">
              <div className="text-[11px] uppercase tracking-wide text-zinc-600">Invited</div>
              <div className="text-xl font-semibold text-zinc-100">{dashboard.metrics.invited}</div>
            </Card>
            <Card className="p-3">
              <div className="text-[11px] uppercase tracking-wide text-zinc-600">Accepted</div>
              <div className="text-xl font-semibold text-zinc-100">{dashboard.metrics.accepted}</div>
            </Card>
            <Card className="p-3">
              <div className="text-[11px] uppercase tracking-wide text-zinc-600">Stuck (&gt;48h)</div>
              <div
                className={`text-xl font-semibold ${
                  dashboard.metrics.stuck > 0 ? "text-amber-400" : "text-zinc-100"
                }`}
              >
                {dashboard.metrics.stuck}
              </div>
            </Card>
            <Card className="p-3">
              <div className="text-[11px] uppercase tracking-wide text-zinc-600">
                Avg. time to first task
              </div>
              <div className="text-xl font-semibold text-zinc-100">
                {dashboard.metrics.avg_minutes_to_first_task != null
                  ? `${dashboard.metrics.avg_minutes_to_first_task}m`
                  : "—"}
              </div>
            </Card>
          </div>

          {dashboard.members.length > 0 && (
            <Card className="mb-4 overflow-hidden">
              <table className="w-full text-left text-xs">
                <thead className="text-[11px] uppercase tracking-wide text-zinc-600">
                  <tr className="border-b border-zinc-800">
                    <th className="px-4 py-2 font-medium">Member</th>
                    <th className="px-2 py-2 font-medium">Role</th>
                    <th className="px-2 py-2 font-medium">Checklist</th>
                    <th className="px-2 py-2 font-medium">First task</th>
                    <th className="px-4 py-2 font-medium">Last activity</th>
                  </tr>
                </thead>
                <tbody>
                  {dashboard.members.map((m) => (
                    <tr key={m.user_id} className="border-b border-zinc-800/40 text-zinc-400">
                      <td className="px-4 py-2 text-zinc-200">{m.name}</td>
                      <td className="px-2 py-2">{m.platform_role}</td>
                      <td className="px-2 py-2">
                        <Badge tone={m.done >= m.total && m.total > 0 ? "green" : "amber"}>
                          {m.done}/{m.total}
                        </Badge>
                      </td>
                      <td className="px-2 py-2">
                        {m.first_task_minutes != null ? `${Math.round(m.first_task_minutes)}m` : "—"}
                      </td>
                      <td className="px-4 py-2 text-zinc-600">
                        {m.last_activity ? timeAgo(m.last_activity) : "not started"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          <h2 className="mb-2 text-sm font-semibold">Invites</h2>
          {dashboard.invites.length === 0 ? (
            <Empty>
              No invites yet. In chat, ask the assistant to “add Sarah as an operator” — it prepares a
              tier-3 approval, and on approval the one-time link is emailed.
            </Empty>
          ) : (
            <div className="space-y-2">
              {dashboard.invites.map((i) => (
                <Card key={i.id} className="flex items-center gap-3 px-4 py-3">
                  <Badge tone={INVITE_TONE[i.status] ?? "zinc"}>{i.status}</Badge>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-zinc-200">
                      {i.name} <span className="text-zinc-500">· {i.role}</span>
                    </div>
                    <div className="truncate text-xs text-zinc-500">
                      {i.email} · invited {timeAgo(i.created_at)}
                      {i.accepted_at ? ` · accepted ${timeAgo(i.accepted_at)}` : ""}
                    </div>
                  </div>
                  {i.status === "invited" && (
                    <div className="flex gap-2">
                      <Btn
                        className="!px-2 !py-1 !text-xs"
                        tone="zinc"
                        disabled={busy}
                        onClick={() => void inviteAction(i.id, "resend")}
                      >
                        Resend
                      </Btn>
                      <Btn
                        className="!px-2 !py-1 !text-xs"
                        tone="zinc"
                        disabled={busy}
                        onClick={() => void inviteAction(i.id, "revoke")}
                      >
                        Revoke
                      </Btn>
                    </div>
                  )}
                </Card>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
