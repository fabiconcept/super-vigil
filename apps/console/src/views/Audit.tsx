import { useEffect, useState } from "react";
import type { AuditEntryDto } from "@ai/shared";
import { api, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, inputClass } from "../components/ui";

const RESULT_TONE: Record<string, "green" | "red" | "amber" | "blue"> = {
  ok: "green",
  error: "red",
  blocked: "amber",
  pending: "blue",
};

export function Audit() {
  const [entries, setEntries] = useState<AuditEntryDto[] | null>(null);
  const [total, setTotal] = useState(0);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = (action: string) => {
    api<{ entries: AuditEntryDto[]; total: number; error?: string }>(
      `/api/audit?limit=200${action ? `&action=${encodeURIComponent(action)}` : ""}`,
    )
      .then((r) => {
        if (r.error) setError(r.error);
        else {
          setEntries(r.entries);
          setTotal(r.total);
          setError(null);
        }
      })
      .catch((err) => setError(String(err)));
  };

  useEffect(() => {
    load(filter);
  }, []);

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!entries) return <div className="p-6"><Spinner /></div>;

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mb-3 flex items-center gap-2">
        <input
          className={`${inputClass} max-w-xs`}
          placeholder="filter by action prefix, e.g. approval."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && load(filter)}
        />
        <Btn className="!px-3 !py-1.5 !text-xs" onClick={() => load(filter)}>
          Search
        </Btn>
        <span className="text-xs text-zinc-600">{total} entries</span>
      </div>

      {entries.length === 0 && <Empty>Nothing recorded yet.</Empty>}

      <div className="space-y-1">
        {entries.map((e) => (
          <Card key={e.id} className="px-3 py-2">
            <button
              className="flex w-full items-center gap-3 text-left"
              onClick={() => setExpanded(expanded === e.id ? null : e.id)}
            >
              <Badge tone={RESULT_TONE[e.result] ?? "zinc"}>{e.result}</Badge>
              <span className="font-mono text-xs text-sky-300">{e.action}</span>
              <span className="truncate text-xs text-zinc-400">
                {e.actor_name ?? "system"}
                {e.target_type ? ` → ${e.target_type}` : ""}
                {e.target_id ? `:${String(e.target_id).slice(0, 8)}` : ""}
              </span>
              {e.detail && <span className="truncate text-[11px] text-zinc-600">{e.detail}</span>}
              <span className="ml-auto shrink-0 text-[11px] text-zinc-600">{timeAgo(e.at)}</span>
            </button>
            {expanded === e.id && (
              <div className="mt-2 grid gap-2 text-[11px] md:grid-cols-2">
                <div>
                  <div className="mb-0.5 font-semibold uppercase text-zinc-600">Inputs</div>
                  <pre className="overflow-x-auto rounded bg-zinc-950 p-2 text-zinc-400">
                    {JSON.stringify(e.inputs, null, 2) ?? "—"}
                  </pre>
                </div>
                <div>
                  <div className="mb-0.5 font-semibold uppercase text-zinc-600">Before</div>
                  <pre className="overflow-x-auto rounded bg-zinc-950 p-2 text-zinc-400">
                    {JSON.stringify(e.before_values, null, 2) ?? "—"}
                  </pre>
                </div>
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
