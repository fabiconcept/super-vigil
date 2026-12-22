import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireIdentity } from "../auth.js";
import { getCodeRun, listCodeRuns, startCodeRun } from "../code/agent.js";
import { requestMerge } from "../code/merge.js";
import { startRevertRun } from "../code/revert.js";
import { releaseNotes } from "../code/notes.js";
import { startDepsUpdate } from "../code/deps.js";

/** Identity of an admin, or throws 401/403. */
function adminIdentity(req: FastifyRequest) {
  const identity = requireIdentity(req);
  if (identity.platformRole !== "admin") {
    const err = new Error("admins only") as Error & { statusCode: number };
    err.statusCode = 403;
    throw err;
  }
  return identity;
}

const MERGE_ERRORS: Record<string, number> = {
  kill_switch: 403,
  forbidden: 403,
  not_found: 404,
  already_merged: 409,
  not_ready: 409,
  non_fast_forward: 409,
  no_branch: 409,
  branch_missing: 409,
};

/**
 * Code runs API (admin-only): list/inspect runs, start new ones, merge a
 * finished run (auto-merge or tier-4 owner approval — T5.3), revert a
 * merged run and render release notes (T5.4). The chat tools `code_task`,
 * `git_merge`, `git_revert` and `release_notes` call the same handlers.
 */
export async function codeRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/code/runs", async (req) => {
    adminIdentity(req);
    const limit = Number((req.query as { limit?: string }).limit ?? 50);
    return { runs: await listCodeRuns(limit) };
  });

  app.get<{ Params: { id: string } }>("/api/code/runs/:id", async (req, reply) => {
    adminIdentity(req);
    const run = await getCodeRun(req.params.id);
    if (!run) return reply.code(404).send({ error: "not_found" });
    return { run };
  });

  app.post<{ Body: { task?: unknown; repo_url?: unknown } }>("/api/code/runs", async (req, reply) => {
    const identity = adminIdentity(req);
    const task = typeof req.body?.task === "string" ? req.body.task : "";
    // Optional per-run repo (evals pass a freshly materialised fixture origin).
    const repoUrl =
      typeof req.body?.repo_url === "string" && req.body.repo_url.length > 0
        ? req.body.repo_url
        : undefined;
    const result = await startCodeRun({ task, repoUrl, requester: identity });
    if ("error" in result) {
      const code =
        result.error === "kill_switch" || result.error === "flag_off"
          ? 403
          : result.error === "task_required"
            ? 400
            : 409;
      return reply.code(code).send({ error: result.error });
    }
    return reply.code(202).send(result);
  });

  /** Merge a finished run: immediately when eligible, else tier-4 approval. */
  app.post<{ Params: { id: string } }>("/api/code/runs/:id/merge", async (req, reply) => {
    const identity = adminIdentity(req);
    const result = await requestMerge(req.params.id, identity);
    if ("error" in result) {
      return reply
        .code(MERGE_ERRORS[result.error] ?? 400)
        .send({ error: result.error, reasons: result.reasons ?? [] });
    }
    return reply.code("merged" in result ? 200 : 202).send(result);
  });

  /** Undo a merged run on its own branch (T5.4). */
  app.post<{ Params: { id: string } }>("/api/code/runs/:id/revert", async (req, reply) => {
    const identity = adminIdentity(req);
    const result = await startRevertRun(req.params.id, identity);
    if ("error" in result) {
      const code =
        result.error === "kill_switch" || result.error === "budget_blocked"
          ? 403
          : result.error === "not_found"
            ? 404
            : 409;
      return reply.code(code).send({ error: result.error });
    }
    return reply.code(202).send(result);
  });

  /** Plain-language notes of what merged since the last tag (T5.4). */
  app.get<{ Querystring: { since?: string } }>("/api/code/release-notes", async (req, reply) => {
    adminIdentity(req);
    const result = await releaseNotes({ since: req.query.since });
    if ("error" in result) return reply.code(409).send(result);
    return result;
  });

  /** Manual trigger for the weekly dependency refresh (T5.6; the job runs it too). */
  app.post("/api/code/deps", async (req, reply) => {
    adminIdentity(req);
    const result = await startDepsUpdate();
    if ("error" in result) {
      const code =
        result.error === "kill_switch" || result.error === "budget_blocked" ? 403 : 409;
      return reply.code(code).send({ error: result.error });
    }
    return reply.code(202).send(result);
  });
}
