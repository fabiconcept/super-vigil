import { useCallback, useEffect, useRef, useState } from "react";
import { api, post, timeAgo } from "../api";
import { Badge, Btn, Card, Empty, ErrorNote, Spinner } from "../components/ui";

interface CodeRun {
  id: string;
  kind: string;
  task: string;
  status: string;
  branch: string | null;
  commit_sha: string | null;
  pr_number: number | null;
  pr_url: string | null;
  summary_what: string | null;
  summary_why: string | null;
  summary_undo: string | null;
  risk: string | null;
  diff_files: number;
  diff_added: number;
  diff_deleted: number;
  protected_paths: boolean;
  tests_passed: boolean | null;
  tests_output: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

const STATUS_TONE: Record<string, "green" | "amber" | "red" | "zinc" | "blue"> = {
  queued: "amber",
  running: "blue",
  pushed: "blue",
  pr_open: "green",
  merged: "green",
  reverted: "zinc",
  failed: "red",
  skipped: "zinc",
};

const ACTIVE = new Set(["queued", "running"]);

export function Code() {
  const [runs, setRuns] = useState<CodeRun[] | null>(null);
  const [task, setTask] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [merging, setMerging] = useState<string | null>(null);
  const [reverting, setReverting] = useState<string | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(() => {
    api<{ runs: CodeRun[] }>("/api/code/runs")
      .then((r) => setRuns(r.runs))
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    load();
    // Poll while anything is in flight so the list self-updates.
    timer.current = setInterval(() => {
      setRuns((current) => {
        if (current?.some((r) => ACTIVE.has(r.status))) load();
        return current;
      });
    }, 5000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [load]);

  const start = async () => {
    if (!task.trim()) return;
    setStarting(true);
    setError(null);
    try {
      await post("/api/code/runs", { task });
      setTask("");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const merge = async (id: string) => {
    setMerging(id);
    setError(null);
    setNote(null);
    try {
      const res = await post<{ merged?: true; approval_id?: string; reasons?: string[] }>(
        `/api/code/runs/${id}/merge`,
      );
      if (res.merged) setNote("Merged into the base branch.");
      else if (res.approval_id)
        setNote(`Sent to the owner for approval${res.reasons?.length ? `: ${res.reasons.join("; ")}` : "."}`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(null);
    }
  };

  const revert = async (id: string) => {
    setReverting(id);
    setError(null);
    setNote(null);
    try {
      await post<{ run_id: string }>(`/api/code/runs/${id}/revert`);
      setNote("Revert started on its own branch — it lands through Merge like any change.");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReverting(null);
    }
  };

  const toggleNotes = async () => {
    if (notesOpen) {
      setNotesOpen(false);
      return;
    }
    setNotesOpen(true);
    if (notes !== null) return;
    try {
      const res = await api<{ notes: string }>("/api/code/release-notes");
      setNotes(res.notes);
    } catch (err) {
      setNotes(`Could not load release notes: ${err instanceof Error ? err.message : err}`);
    }
  };

  if (!runs) return <div className="p-6"><Spinner /></div>;

  return (
    <div className="h-full overflow-y-auto p-6">
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
      {note && (
        <div className="mb-4 rounded-md border border-blue-900 bg-blue-950/40 px-3 py-2 text-xs text-blue-300">
          {note}
        </div>
      )}

      <Card className="mb-6 p-4">
        <div className="mb-2 text-sm font-semibold">Ask the Code agent</div>
        <p className="mb-3 text-xs text-zinc-500">
          Runs in an isolated sandbox: it understands the code, changes it, adds or updates a test,
          verifies the suite, commits on a feature branch and opens a PR. It never pushes to main.
        </p>
        <textarea
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={3}
          placeholder="e.g. Fix the timezone bug in reminder scheduling: reminders fire at the wrong local time for users west of UTC. Add a test."
          className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600 focus:border-blue-600 focus:outline-none"
        />
        <div className="mt-2 flex justify-end">
          <Btn disabled={starting || !task.trim()} onClick={() => void start()}>
            {starting ? "Starting…" : "Start run"}
          </Btn>
        </div>
      </Card>

      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Runs</h2>
        <button
          className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] font-medium text-zinc-300 hover:border-blue-600 hover:text-white"
          onClick={() => void toggleNotes()}
        >
          {notesOpen ? "Hide release notes" : "Release notes"}
        </button>
      </div>
      {notesOpen && notes && (
        <Card className="mb-4 p-4">
          <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap text-xs text-zinc-300">
            {notes}
          </pre>
        </Card>
      )}
      {runs.length === 0 ? (
        <Empty>No code runs yet. Describe a change above and the Code agent will open a PR.</Empty>
      ) : (
        <div className="space-y-2">
          {runs.map((r) => (
            <Card key={r.id} className="px-4 py-3">
              <div className="flex items-center gap-3">
                <Badge tone={STATUS_TONE[r.status] ?? "zinc"}>{r.status}</Badge>
                {r.kind !== "task" && <Badge tone="zinc">{r.kind}</Badge>}
                {r.tests_passed === true && <Badge tone="green">tests passed</Badge>}
                {r.tests_passed === false && <Badge tone="red">tests failed</Badge>}
                {r.protected_paths && <Badge tone="amber">protected paths</Badge>}
                {r.risk && (
                  <Badge tone={r.risk === "high" ? "red" : "zinc"}>{r.risk} risk</Badge>
                )}
                <button
                  className="min-w-0 flex-1 truncate text-left text-sm text-zinc-200 hover:text-white"
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                  title={r.task}
                >
                  {r.task}
                </button>
                {r.pr_url && (
                  <a
                    href={r.pr_url}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 text-xs text-blue-400 hover:underline"
                  >
                    PR #{r.pr_number}
                  </a>
                )}
                {(r.status === "pr_open" || r.status === "pushed") && (
                  <button
                    className="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-[11px] font-medium text-zinc-300 hover:border-blue-600 hover:text-white disabled:opacity-50"
                    disabled={merging === r.id}
                    onClick={() => void merge(r.id)}
                  >
                    {merging === r.id ? "Merging…" : "Merge"}
                  </button>
                )}
                {r.status === "merged" && r.kind !== "revert" && (
                  <button
                    className="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-[11px] font-medium text-zinc-300 hover:border-amber-600 hover:text-white disabled:opacity-50"
                    disabled={reverting === r.id}
                    onClick={() => void revert(r.id)}
                  >
                    {reverting === r.id ? "Reverting…" : "Revert"}
                  </button>
                )}
                <span className="shrink-0 text-[11px] text-zinc-600">{timeAgo(r.created_at)}</span>
              </div>

              {open === r.id && (
                <div className="mt-3 space-y-2 border-t border-zinc-800 pt-3 text-xs">
                  {r.summary_what && (
                    <div>
                      <div className="text-[11px] uppercase tracking-wide text-zinc-600">
                        What changed
                      </div>
                      <div className="text-zinc-300">{r.summary_what}</div>
                    </div>
                  )}
                  {r.summary_why && (
                    <div>
                      <div className="text-[11px] uppercase tracking-wide text-zinc-600">Why</div>
                      <div className="text-zinc-300">{r.summary_why}</div>
                    </div>
                  )}
                  {r.summary_undo && (
                    <div>
                      <div className="text-[11px] uppercase tracking-wide text-zinc-600">
                        How to undo
                      </div>
                      <div className="text-zinc-300">{r.summary_undo}</div>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-4 text-zinc-500">
                    {r.branch && <span>branch: <span className="text-zinc-300">{r.branch}</span></span>}
                    {r.commit_sha && (
                      <span>commit: <span className="text-zinc-300">{r.commit_sha.slice(0, 8)}</span></span>
                    )}
                    <span>
                      diff: {r.diff_files} file(s), +{r.diff_added}/−{r.diff_deleted}
                    </span>
                    {r.finished_at && <span>finished {timeAgo(r.finished_at)}</span>}
                  </div>
                  {r.error && (
                    <pre className="whitespace-pre-wrap rounded bg-red-950/40 p-2 text-red-300">
                      {r.error}
                    </pre>
                  )}
                  {r.tests_output && (
                    <details>
                      <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">
                        Test output
                      </summary>
                      <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap rounded bg-zinc-950 p-2 text-zinc-400">
                        {r.tests_output}
                      </pre>
                    </details>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
