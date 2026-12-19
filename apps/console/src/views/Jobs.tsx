import { useEffect, useState } from "react";
import { api, timeAgo } from "../api";
import { Badge, Card, Empty, ErrorNote, Spinner } from "../components/ui";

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

const TONE: Record<string, "green" | "red" | "amber" | "blue" | "zinc"> = {
  done: "green",
  failed: "red",
  running: "blue",
  queued: "amber",
  paused: "zinc",
  cancelled: "zinc",
};

export function Jobs() {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ jobs: Job[] }>("/api/jobs")
      .then((r) => setJobs(r.jobs))
      .catch((err) => setError(String(err)));
  }, []);

  if (error) return <div className="p-6"><ErrorNote>{error}</ErrorNote></div>;
  if (!jobs) return <div className="p-6"><Spinner /></div>;
  if (jobs.length === 0) return <div className="p-6"><Empty>No jobs queued.</Empty></div>;

  return (
    <div className="h-full overflow-y-auto p-6">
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
              run {timeAgo(job.run_at)} · attempts {job.attempts}/{job.max_attempts}
            </span>
          </Card>
        ))}
      </div>
    </div>
  );
}
