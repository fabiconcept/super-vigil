import { useEffect, useState } from "react";
import type { SpendSummary, UsageRowDto } from "@ai/shared";
import { api, timeAgo } from "../api";
import { Badge, Card, Empty, ErrorNote, Spinner } from "../components/ui";

interface BudgetAlert {
  id: string;
  at: string;
  percent: number;
  acknowledged_at: string | null;
}

export function Spend() {
  const [summary, setSummary] = useState<SpendSummary | null>(null);
  const [alerts, setAlerts] = useState<BudgetAlert[]>([]);
  const [recent, setRecent] = useState<UsageRowDto[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ summary: SpendSummary; alerts: BudgetAlert[]; recent: UsageRowDto[] }>("/api/spend")
      .then((r) => {
        setSummary(r.summary);
        setAlerts(r.alerts);
        setRecent(r.recent);
      })
      .catch((err) => setError(String(err)));
  }, []);

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!summary) return <div className="p-6"><Spinner /></div>;

  const pct = Math.round(summary.percent * 100) / 100;
  return (
    <div className="h-full space-y-4 overflow-y-auto p-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500">Spent this month</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100">
            ${summary.spent_usd.toFixed(2)}
          </div>
          <div className="text-xs text-zinc-500">of ${summary.limit_usd.toFixed(2)}</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500">Usage</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-100">{pct}%</div>
          <div className="mt-2 h-1.5 overflow-hidden rounded bg-zinc-800">
            <div
              className={`h-full ${pct >= 100 ? "bg-red-500" : pct >= 80 ? "bg-amber-500" : "bg-emerald-500"}`}
              style={{ width: `${Math.min(100, pct)}%` }}
            />
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500">Blocked categories</div>
          <div className="mt-2 flex flex-wrap gap-1">
            {summary.blocked_categories.length === 0 ? (
              <span className="text-sm text-zinc-500">none</span>
            ) : (
              summary.blocked_categories.map((c) => (
                <Badge key={c} tone="red">
                  {c}
                </Badge>
              ))
            )}
          </div>
          <div className="mt-1 text-[11px] text-zinc-600">chat + incident always on</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500">Alerts hit</div>
          <div className="mt-2 flex flex-wrap gap-1">
            {summary.alerts_hit.length === 0 ? (
              <span className="text-sm text-zinc-500">none yet</span>
            ) : (
              summary.alerts_hit.map((a) => (
                <Badge key={a} tone="amber">
                  {a}%
                </Badge>
              ))
            )}
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
            By category
          </h3>
          {Object.keys(summary.by_category).length === 0 && (
            <div className="text-sm text-zinc-600">No spend yet.</div>
          )}
          {Object.entries(summary.by_category).map(([cat, usd]) => (
            <div key={cat} className="flex justify-between border-b border-zinc-800/50 py-1 text-sm">
              <span className="text-zinc-400">{cat}</span>
              <span className="text-zinc-200">${usd.toFixed(4)}</span>
            </div>
          ))}
        </Card>
        <Card className="p-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
            By model role
          </h3>
          {Object.keys(summary.by_role).length === 0 && (
            <div className="text-sm text-zinc-600">No spend yet.</div>
          )}
          {Object.entries(summary.by_role).map(([role, usd]) => (
            <div key={role} className="flex justify-between border-b border-zinc-800/50 py-1 text-sm">
              <span className="text-zinc-400">{role}</span>
              <span className="text-zinc-200">${usd.toFixed(4)}</span>
            </div>
          ))}
        </Card>
      </div>

      {alerts.length > 0 && (
        <Card className="p-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
            Budget alerts
          </h3>
          <div className="space-y-1">
            {alerts.map((a) => (
              <div key={a.id} className="flex justify-between text-sm">
                <span className="text-zinc-400">
                  {a.percent}% of limit · {timeAgo(a.at)}
                </span>
                <Badge tone={a.acknowledged_at ? "green" : "amber"}>
                  {a.acknowledged_at ? "acknowledged" : "new"}
                </Badge>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="overflow-hidden">
        <h3 className="border-b border-zinc-800 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
          Recent calls
        </h3>
        {recent.length === 0 ? (
          <div className="p-4">
            <Empty>No model calls yet.</Empty>
          </div>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="text-[11px] uppercase tracking-wide text-zinc-600">
              <tr className="border-b border-zinc-800">
                <th className="px-4 py-1.5">When</th>
                <th className="px-2 py-1.5">Role</th>
                <th className="px-2 py-1.5">Model</th>
                <th className="px-2 py-1.5">Category</th>
                <th className="px-2 py-1.5">Tokens</th>
                <th className="px-2 py-1.5">Cost</th>
                <th className="px-2 py-1.5">Status</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((u) => (
                <tr key={u.id} className="border-b border-zinc-800/40 text-zinc-400">
                  <td className="px-4 py-1.5 text-zinc-500">{timeAgo(u.at)}</td>
                  <td className="px-2 py-1.5">{u.role}</td>
                  <td className="px-2 py-1.5 font-mono">{u.model}</td>
                  <td className="px-2 py-1.5">{u.category}</td>
                  <td className="px-2 py-1.5">
                    {u.input_tokens}/{u.output_tokens}
                  </td>
                  <td className="px-2 py-1.5">${Number(u.cost_usd).toFixed(4)}</td>
                  <td className="px-2 py-1.5">
                    <Badge tone={u.status === "ok" ? "green" : u.status === "blocked" ? "amber" : "red"}>
                      {u.status}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
