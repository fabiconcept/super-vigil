import type { FastifyInstance } from "fastify";
import type { Identity } from "@ai/shared";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query } from "../db.js";
import { createApproval } from "../approvals/engine.js";
import {
  WORKER_TEMPLATES,
  activateWorker,
  deleteWorker,
  insertWorker,
  listWorkers,
  pauseWorker,
  resumeWorker,
  templateFor,
  type WorkerRow,
} from "../scheduling/workers.js";

/**
 * FR-25 + rules for additions (R1–R6): the catalog is the template list.
 * Owners activate directly (still dry-run, R4); everyone else proposes and
 * the owner gets an R2 proposal card in the approvals inbox.
 *
 * Shared by the console route and the chat `propose_worker` tool.
 */
export interface CreateWorkerBody {
  template?: string;
  name?: string;
  instruction?: string;
  schedule_cron?: string;
  timezone?: string;
  budget_usd?: number;
}

export async function handleCreateWorker(
  identity: Identity,
  body: CreateWorkerBody,
): Promise<
  { error: string } | { worker: WorkerRow; approval?: { id: string; preview_title: string } }
> {
  const tpl = templateFor(body.template ?? "");
  if (!tpl) return { error: "unknown_template" };

  const name = body.name?.trim() || tpl.name;
  const instruction = body.instruction?.trim() || tpl.instruction;
  const scheduleCron = body.schedule_cron?.trim() || tpl.scheduleCron;
  if (instruction.length > 2000) return { error: "instruction_too_long" };

  const worker = await insertWorker({
    name,
    template: tpl.template,
    instruction,
    scheduleCron,
    timezone: body.timezone,
    budgetUsd: body.budget_usd ?? null,
    createdBy: identity.userId,
  });

  // Owner = the catalog approver: create straight to active, dry-run first.
  if (identity.isOwner) {
    const active = await activateWorker(worker.id);
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "worker.create",
      targetType: "worker",
      targetId: worker.id,
      inputs: { template: tpl.template, schedule_cron: scheduleCron, direct: true },
      result: "ok",
    });
    return { worker: active ?? worker };
  }

  // R2 proposal card: what it is, why, tools, data, how to remove.
  const approval = await createApproval({
    requester: identity,
    tier: 2,
    actionType: "worker.create",
    payload: { worker_id: worker.id },
    previewTitle: `Add worker: ${name}`,
    previewBody: [
      `What: scheduled "${tpl.template}" worker running on schedule "${scheduleCron}" (${body.timezone ?? "UTC"}).`,
      `Why: ${instruction}`,
      `Tools: none beyond its own schedule and ${tpl.risk} operations.`,
      `Data: ${tpl.touches}`,
      `Risk: ${tpl.risk}. Starts in dry-run mode; you can widen it after a clean trial.`,
      `Remove: pause or delete it any time from the Jobs view.`,
    ].join("\n"),
  });
  await query("UPDATE workers SET approval_id = $2 WHERE id = $1", [worker.id, approval.id]);
  await audit({
    actorId: identity.userId,
    actorName: identity.name,
    action: "worker.propose",
    targetType: "worker",
    targetId: worker.id,
    inputs: { template: tpl.template, schedule_cron: scheduleCron },
    result: "pending",
  });
  return { worker, approval: { id: approval.id, preview_title: approval.preview_title } };
}

export async function workerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/workers", async (req) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return { workers: [], templates: [] };
    return {
      workers: await listWorkers(),
      // The catalog itself is read-only for everyone (R1).
      templates: WORKER_TEMPLATES,
    };
  });

  app.post<{ Body: CreateWorkerBody }>("/api/workers", async (req, reply) => {
    const identity = requireIdentity(req);
    const result = await handleCreateWorker(identity, req.body ?? {});
    if ("error" in result) return reply.code(400).send({ error: result.error });
    return result;
  });

  app.post<{ Params: { id: string } }>("/api/workers/:id/pause", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
    const worker = await pauseWorker(req.params.id);
    if (!worker) return reply.code(404).send({ error: "not_found" });
    await workerAudit(identity, "worker.pause", worker);
    return { worker };
  });

  app.post<{ Params: { id: string } }>("/api/workers/:id/resume", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
    const worker = await resumeWorker(req.params.id);
    if (!worker) return reply.code(404).send({ error: "not_found_or_proposed" });
    await workerAudit(identity, "worker.resume", worker);
    return { worker };
  });

  app.delete<{ Params: { id: string } }>("/api/workers/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
    const worker = await deleteWorker(req.params.id);
    if (!worker) return reply.code(404).send({ error: "not_found" });
    await workerAudit(identity, "worker.delete", worker);
    return { worker };
  });

  /** R4: only the owner may widen a worker past dry-run. */
  app.patch<{ Params: { id: string }; Body: { dry_run?: boolean } }>(
    "/api/workers/:id",
    async (req, reply) => {
      const identity = requireIdentity(req);
      if (!identity.isOwner) return reply.code(403).send({ error: "owner only" });
      if (typeof req.body?.dry_run !== "boolean") {
        return reply.code(400).send({ error: "dry_run_required" });
      }
      const { rows } = await query<WorkerRow>(
        `UPDATE workers SET dry_run = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [req.params.id, req.body.dry_run],
      );
      const worker = rows[0];
      if (!worker) return reply.code(404).send({ error: "not_found" });
      await workerAudit(identity, "worker.update", worker, { dry_run: req.body.dry_run });
      return { worker };
    },
  );
}

async function workerAudit(
  identity: Identity,
  action: string,
  worker: WorkerRow,
  inputs?: Record<string, unknown>,
): Promise<void> {
  await audit({
    actorId: identity.userId,
    actorName: identity.name,
    action,
    targetType: "worker",
    targetId: worker.id,
    inputs,
    result: "ok",
  });
}
