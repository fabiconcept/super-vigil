import { useCallback, useEffect, useState } from "react";
import { api, post, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, inputClass } from "../components/ui";

interface Incident {
  id: string;
  fingerprint: string;
  title: string;
  severity: string;
  status: string;
  source: string;
  occurrences: number;
  detected_at: string;
  last_seen_at: string;
  mitigated_at: string | null;
  closed_at: string | null;
  fix_attempts: number;
  pr_url: string | null;
  timeline: TimelineEntry[];
  lessons: string | null;
}

interface TimelineEntry {
  at?: string;
  event?: string;
  actor?: string;
  detail?: string;
}

interface LogRow {
  id: string;
  ts: string;
  level: string;
  source: string;
  message: string;
}

interface Detail {
  incident: Incident;
  logs: LogRow[];
  circuit_open: boolean;
}

const SEV_TONE: Record<string, "red" | "amber" | "blue" | "zinc"> = {
  critical: "red",
  major: "amber",
  minor: "blue",
  info: "zinc",
};
const STATUS_TONE: Record<string, "red" | "amber" | "blue" | "green" | "zinc"> = {
  open: "red",
  mitigating: "amber",
  fixing: "blue",
  resolved: "green",
  closed: "zinc",
};
const OPEN_STATES = new Set(["open", "mitigating", "fixing"]);

export function Incidents() {
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lessons, setLessons] = useState("");
  const [mitigateAction, setMitigateAction] = useState("flag_off");
  const [flagKey, setFlagKey] = useState("");

  const load = useCallback(() => {
    api<{ incidents: Incident[] }>("/api/incidents")
      .then((r) => setIncidents(r.incidents))
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(load, [load]);

  const openDetail = useCallback((id: string) => {
    setSelected(id);
    setDetail(null);
    setActionError(null);
    setLessons("");
    api<Detail>(`/api/incidents/${id}`)
      .then(setDetail)
      .catch((err) => setActionError(String(err)));
  }, []);

  const act = useCallback(
    async (path: string, body?: unknown) => {
      if (!selected) return;
      setActionError(null);
      try {
        await post(`/api/incidents/${selected}${path}`, body);
        await openDetail(selected);
        load();
      } catch (err) {
        setActionError(String(err));
      }
    },
    [selected, openDetail, load],
  );

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!incidents) return <div className="p-6"><Spinner /></div>;
  if (incidents.length === 0)
    return (
      <div className="p-6">
        <Empty>No incidents — errors are ingested and grouped here as they arrive (Phase 6).</Empty>
      </div>
    );

  const selectedIncident = detail?.incident ?? incidents.find((i) => i.id === selected) ?? null;

  return (
    <div className="flex h-full overflow-hidden">
      <div className="h-full w-1/2 overflow-y-auto border-r border-zinc-800 p-6">
        <div className="space-y-2">
          {incidents.map((i) => (
            <div
              key={i.id}
              role="button"
              tabIndex={0}
              onClick={() => openDetail(i.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") openDetail(i.id);
              }}
              className={`rounded-lg border border-zinc-800 bg-zinc-900/60 flex cursor-pointer items-center gap-3 px-4 py-3 ${selected === i.id ? "border-sky-700" : ""}`}
            >
              <Badge tone={SEV_TONE[i.severity] ?? "zinc"}>{i.severity}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-zinc-200">{i.title}</div>
                <div className="truncate font-mono text-[11px] text-zinc-600">{i.fingerprint}</div>
              </div>
              <span className="text-[11px] text-zinc-500">
                {i.occurrences}× · last {timeAgo(i.last_seen_at)}
              </span>
              <Badge tone={STATUS_TONE[i.status] ?? "zinc"}>{i.status}</Badge>
              {i.pr_url && (
                <a
                  href={i.pr_url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="text-xs text-sky-400 hover:underline"
                >
                  PR
                </a>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="h-full w-1/2 overflow-y-auto p-6">
        {!selectedIncident ? (
          <Empty>Select an incident to see its timeline, raw events and actions.</Empty>
        ) : (
          <div className="space-y-4">
            <div>
              <div className="flex items-center gap-2">
                <Badge tone={SEV_TONE[selectedIncident.severity] ?? "zinc"}>
                  {selectedIncident.severity}
                </Badge>
                <Badge tone={STATUS_TONE[selectedIncident.status] ?? "zinc"}>
                  {selectedIncident.status}
                </Badge>
                <span className="text-[11px] text-zinc-500">
                  {selectedIncident.occurrences}× · source {selectedIncident.source} · detected{" "}
                  {timeAgo(selectedIncident.detected_at)}
                </span>
              </div>
              <h2 className="mt-2 text-sm font-medium text-zinc-100">{selectedIncident.title}</h2>
              <div className="mt-1 font-mono text-[11px] text-zinc-600">
                {selectedIncident.fingerprint}
              </div>
              {detail?.circuit_open && (
                <div className="mt-2 rounded border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                  Circuit open — {selectedIncident.fix_attempts} fix attempts exhausted; automated
                  fixes are paused until the owner resets them.
                </div>
              )}
              {actionError && (
                <div className="mt-2">
                  <ErrorNote>{actionError}</ErrorNote>
                </div>
              )}
            </div>

            {/* Actions — the FR-18 ladder */}
            <Card className="space-y-3 px-4 py-3">
              <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                Mitigation ladder
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selectedIncident.status === "open" && (
                  <Btn onClick={() => act("/ack")}>Acknowledge (confirm real)</Btn>
                )}
                {OPEN_STATES.has(selectedIncident.status) && (
                  <>
                    <select
                      className={inputClass}
                      value={mitigateAction}
                      onChange={(e) => setMitigateAction(e.target.value)}
                    >
                      <option value="flag_off">Switch a feature flag off</option>
                      <option value="rollback">Roll back the last deploy</option>
                      <option value="restart">Restart the service</option>
                    </select>
                    {mitigateAction === "flag_off" && (
                      <input
                        className={inputClass}
                        placeholder="flag key (e.g. code_agent)"
                        value={flagKey}
                        onChange={(e) => setFlagKey(e.target.value)}
                      />
                    )}
                    <Btn
                      onClick={() =>
                        act("/mitigate", {
                          action: mitigateAction,
                          flag_key: mitigateAction === "flag_off" ? flagKey : undefined,
                        })
                      }
                    >
                      Run rung
                    </Btn>
                  </>
                )}
                {OPEN_STATES.has(selectedIncident.status) && (
                  <>
                    <input
                      className={inputClass}
                      placeholder="Lessons learned (optional, saved to knowledge)"
                      value={lessons}
                      onChange={(e) => setLessons(e.target.value)}
                    />
                    <Btn onClick={() => act("/resolve", { lessons })}>Resolve + write-up</Btn>
                  </>
                )}
                {detail?.circuit_open && (
                  <Btn onClick={() => act("/reset-circuit")}>Reset circuit breaker</Btn>
                )}
              </div>
              {selectedIncident.pr_url && (
                <a
                  href={selectedIncident.pr_url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-sky-400 hover:underline"
                >
                  Fix PR: {selectedIncident.pr_url}
                </a>
              )}
            </Card>

            {/* Timeline (FR-18/FR-21) */}
            <Card className="px-4 py-3">
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-500">
                Timeline
              </div>
              {(selectedIncident.timeline ?? []).length === 0 ? (
                <div className="text-xs text-zinc-600">No entries yet.</div>
              ) : (
                <ul className="space-y-1.5">
                  {(selectedIncident.timeline ?? []).map((e, idx) => (
                    <li key={idx} className="text-xs text-zinc-400">
                      <span className="font-mono text-[10px] text-zinc-600">
                        {typeof e.at === "string" ? e.at.slice(0, 19).replace("T", " ") : ""}
                      </span>{" "}
                      <span className="text-zinc-300">{String(e.event ?? "")}</span>
                      {e.actor ? ` by ${e.actor}` : ""}
                      {e.detail ? ` — ${String(e.detail)}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {/* Recent raw events (FR-16) */}
            <Card className="px-4 py-3">
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-500">
                Recent events
              </div>
              {(detail?.logs ?? []).length === 0 ? (
                <div className="text-xs text-zinc-600">No raw events linked.</div>
              ) : (
                <ul className="space-y-1">
                  {(detail?.logs ?? []).map((l) => (
                    <li key={l.id} className="truncate font-mono text-[11px] text-zinc-500">
                      <span className="text-zinc-600">{l.ts.slice(11, 19)}</span> [{l.level}/{l.source}]{" "}
                      {l.message}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {selectedIncident.lessons && (
              <Card className="px-4 py-3">
                <div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
                  Lessons
                </div>
                <div className="whitespace-pre-wrap text-xs text-zinc-400">
                  {selectedIncident.lessons}
                </div>
              </Card>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
