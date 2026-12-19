import { useCallback, useEffect, useState } from "react";
import type { Identity } from "@ai/shared";
import { api, post } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner, inputClass } from "../components/ui";

interface Job {
  id: string;
  kind: string;
  name: string | null;
  run_at: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  recurring: boolean;
  schedule: string | null;
  cost_usd: string;
  created_at: string;
  finished_at: string | null;
}

interface WorkerTemplate {
  template: string;
  name: string;
  instruction: string;
  scheduleCron: string;
  risk: "read" | "write";
  touches: string;
}

interface Worker {
  id: string;
  name: string;
  template: string;
  instruction: string;
  schedule_cron: string;
  timezone: string;
  risk: "read" | "write";
  status: "proposed" | "active" | "paused" | "disabled";
  dry_run: boolean;
  failure_count: number;
}

const TONE: Record<string, "green" | "red" | "amber" | "blue" | "zinc"> = {
  done: "green",
  failed: "red",
  running: "blue",
  queued: "amber",
  paused: "zinc",
  cancelled: "zinc",
  active: "green",
  proposed: "amber",
  disabled: "red",
  snoozed: "amber",
  pending: "blue",
  acknowledged: "green",
  escalated: "red",
};

export function Jobs({ user }: { user: Identity }) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [workers, setWorkers] = useState<Worker[] | null>(null);
  const [templates, setTemplates] = useState<WorkerTemplate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newTemplate, setNewTemplate] = useState("");
  const [newName, setNewName] = useState("");

  const load = useCallback(() => {
    api<{ jobs: Job[] }>("/api/jobs")
      .then((r) => setJobs(r.jobs))
      .catch((err) => setError(String(err)));
    api<{ workers: Worker[]; templates: WorkerTemplate[] }>("/api/workers")
      .then((r) => {
        setWorkers(r.workers);
        setTemplates(r.templates);
      })
      .catch(() => setWorkers([]));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      load();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const createWorker = () =>
    act(async () => {
      if (!newTemplate) return;
      await post("/api/workers", {
        template: newTemplate,
        name: newName || undefined,
      });
      setNewTemplate("");
      setNewName("");
    });

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!jobs || !workers) return <div className="p-6"><Spinner /></div>;

  return (
    <div className="h-full overflow-y-auto p-6">
      <h2 className="mb-2 text-sm font-semibold">Workers (FR-25)</h2>
      <p className="mb-3 text-xs text-zinc-500">
        Scheduled workers from the owner-approved catalog. New ones start in dry-run;
        {user.isOwner ? " you can widen them after a clean trial." : " the owner approves proposals."}
      </p>

      <Card className="mb-4 flex flex-col gap-2 p-3 sm:flex-row sm:items-end">
        <label className="flex-1 text-xs text-zinc-400">
          Template
          <select
            className={`${inputClass} mt-1`}
            value={newTemplate}
            onChange={(e) => setNewTemplate(e.target.value)}
          >
            <option value="">Choose…</option>
            {templates.map((t) => (
              <option key={t.template} value={t.template}>
                {t.name} ({t.scheduleCron})
              </option>
            ))}
          </select>
        </label>
        <label className="flex-1 text-xs text-zinc-400">
          Name (optional)
          <input
            className={`${inputClass} mt-1`}
            value={newName}
            placeholder="Defaults to template name"
            onChange={(e) => setNewName(e.target.value)}
          />
        </label>
        <Btn onClick={createWorker} disabled={busy || !newTemplate}>
          {user.isOwner ? "Create (dry-run)" : "Propose"}
        </Btn>
      </Card>

      {workers.length === 0 ? (
        <Empty>No workers yet.</Empty>
      ) : (
        <div className="mb-6 space-y-2">
          {workers.map((w) => (
            <Card key={w.id} className="flex items-center gap-3 px-4 py-3">
              <Badge tone={TONE[w.status] ?? "zinc"}>{w.status}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-zinc-200">
                  {w.name}
                  <span className="text-zinc-500"> · {w.template}</span>
                </div>
                <div className="truncate text-[11px] text-zinc-500">
                  {w.schedule_cron} ({w.timezone}) · {w.risk}
                  {w.dry_run ? " · dry-run" : " · live"}
                  {w.failure_count > 0 ? ` · failures ${w.failure_count}/5` : ""}
                </div>
              </div>
              <div className="flex gap-2">
                {w.status === "active" && (
                  <Btn tone="zinc" disabled={busy} onClick={() => act(() => post(`/api/workers/${w.id}/pause`, {}))}>
                    Pause
                  </Btn>
                )}
                {w.status === "paused" && (
                  <Btn tone="zinc" disabled={busy} onClick={() => act(() => post(`/api/workers/${w.id}/resume`, {}))}>
                    Resume
                  </Btn>
                )}
                {user.isOwner && w.status === "active" && (
                  <Btn
                    tone={w.dry_run ? "amber" : "green"}
                    disabled={busy}
                    onClick={() =>
                      act(() =>
                        api(`/api/workers/${w.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({ dry_run: !w.dry_run }),
                        }),
                      )
                    }
                  >
                    {w.dry_run ? "Go live" : "Back to dry-run"}
                  </Btn>
                )}
                <Btn tone="red" disabled={busy} onClick={() => act(() => api(`/api/workers/${w.id}`, { method: "DELETE" }))}>
                  Delete
                </Btn>
              </div>
            </Card>
          ))}
        </div>
      )}

      <h2 className="mb-2 text-sm font-semibold">Job runs</h2>
      {jobs.length === 0 ? (
        <Empty>No jobs queued.</Empty>
      ) : (
        <div className="space-y-2">
          {jobs.map((job) => (
            <Card key={job.id} className="flex items-center gap-3 px-4 py-3">
              <Badge tone={TONE[job.status] ?? "zinc"}>{job.status}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-zinc-200">
                  {job.kind}
                  {job.name ? <span className="text-zinc-500"> · {job.name}</span> : null}
                </div>
                {job.last_error && (
                  <div className="truncate text-[11px] text-red-400">{job.last_error}</div>
                )}
              </div>
              {job.recurring && <Badge tone="violet">{job.schedule ?? "recurring"}</Badge>}
              <span className="text-[11px] text-zinc-500">
                run {new Date(job.run_at).toLocaleString()} · attempts {job.attempts}/{job.max_attempts}
              </span>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
