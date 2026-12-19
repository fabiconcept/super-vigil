import { useEffect, useState } from "react";
import { api, timeAgo } from "../api";
import { Badge, Card, Empty, ErrorNote, Spinner } from "../components/ui";

interface Incident {
  id: string;
  fingerprint: string;
  title: string;
  severity: number;
  status: string;
  source: string;
  occurrences: number;
  detected_at: string;
  last_seen_at: string;
  mitigated_at: string | null;
  closed_at: string | null;
  fix_attempts: number;
  pr_url: string | null;
}

const SEVERITY = ["low", "medium", "high", "critical"];

export function Incidents() {
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ incidents: Incident[] }>("/api/incidents")
      .then((r) => setIncidents(r.incidents))
      .catch((err) => setError(String(err)));
  }, []);

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!incidents) return <div className="p-6"><Spinner /></div>;
  if (incidents.length === 0)
    return (
      <div className="p-6">
        <Empty>No incidents — watchers start reporting in Phase 3.</Empty>
      </div>
    );

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="space-y-2">
        {incidents.map((i) => (
          <Card key={i.id} className="flex items-center gap-3 px-4 py-3">
            <Badge tone={i.severity >= 3 ? "red" : i.severity === 2 ? "amber" : "blue"}>
              {SEVERITY[Math.min(i.severity, 3)]}
            </Badge>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-zinc-200">{i.title}</div>
              <div className="truncate font-mono text-[11px] text-zinc-600">{i.fingerprint}</div>
            </div>
            <span className="text-[11px] text-zinc-500">{i.occurrences}× · last {timeAgo(i.last_seen_at)}</span>
            <Badge tone={i.status === "open" ? "red" : i.status === "mitigated" ? "amber" : "green"}>
              {i.status}
            </Badge>
            {i.pr_url && (
              <a href={i.pr_url} target="_blank" rel="noreferrer" className="text-xs text-sky-400 hover:underline">
                PR
              </a>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
