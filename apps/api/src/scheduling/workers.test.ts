import { afterAll, beforeAll, describe, expect, it } from "vitest";

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import type { Identity } from "@ai/shared";
import { closePool, query, queryOne } from "../db.js";
import {
  MAX_WORKER_FAILURES,
  WORKER_TEMPLATES,
  activateWorker,
  deleteWorker,
  getWorker,
  insertWorker,
  pauseWorker,
  recordWorkerFailure,
  recordWorkerSuccess,
  resumeWorker,
  workerRun,
} from "./workers.js";
import { handleCreateWorker } from "../routes/workers.js";
import { decideApproval } from "../approvals/engine.js";

const RUN = Date.now().toString(36);

const owner: Identity = {
  userId: "",
  name: `WorkerOwner${RUN}`,
  platformRole: "admin",
  isOwner: true,
  level: 1,
};
const operator: Identity = {
  userId: "",
  name: `WorkerOperator${RUN}`,
  platformRole: "operator",
  isOwner: false,
  level: 3,
};

dbDescribe("worker templates + rules for additions (T3.5)", () => {
  beforeAll(async () => {
    const o = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, platform_role, is_owner)
       VALUES ($1, $2, 'admin', TRUE) RETURNING id`,
      [`wk-owner:${RUN}`, owner.name],
    );
    owner.userId = o!.id;
    const p = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, platform_role)
       VALUES ($1, $2, 'operator') RETURNING id`,
      [`wk-op:${RUN}`, operator.name],
    );
    operator.userId = p!.id;
  });

  afterAll(async () => {
    const { purgeTestUsersByPlatformIds } = await import("../test-helpers.js");
    await purgeTestUsersByPlatformIds([`wk-owner:${RUN}`, `wk-op:${RUN}`]);
    await closePool();
  });

  it("exposes exactly the four catalog templates (R1)", () => {
    expect(WORKER_TEMPLATES.map((t) => t.template).sort()).toEqual([
      "cleanup",
      "reminder",
      "report",
      "watcher",
    ]);
    for (const t of WORKER_TEMPLATES) {
      expect(t.scheduleCron.split(" ")).toHaveLength(5);
      expect(t.instruction.length).toBeGreaterThan(10);
      expect(t.touches.length).toBeGreaterThan(10); // R2 proposal card needs data notes
    }
  });

  it("owner creation activates straight away, still dry-run (R4)", async () => {
    const result = await handleCreateWorker(owner, { template: "cleanup", name: `Cleanup ${RUN}` });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.worker.status).toBe("active");
    expect(result.worker.dry_run).toBe(true);
    expect(result.approval).toBeUndefined();

    // A schedules row now drives it.
    const sched = await queryOne<{ id: string; enabled: boolean; payload: { worker_id: string } }>(
      `SELECT id, enabled, payload FROM schedules WHERE id = $1`,
      [result.worker.schedule_id!],
    );
    expect(sched?.enabled).toBe(true);
    expect(sched?.payload.worker_id).toBe(result.worker.id);

    await deleteWorker(result.worker.id);
  });

  it("operator proposals become a tier-2 approval card (R2/R3)", async () => {
    const result = await handleCreateWorker(operator, { template: "report", name: `Report ${RUN}` });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.worker.status).toBe("proposed");
    expect(result.approval?.id).toBeTruthy();

    const approval = await queryOne<{
      status: string;
      tier: number;
      action_type: string;
      preview_title: string;
      preview_body: string;
      payload: { worker_id: string };
    }>(
      `SELECT status, tier, action_type, preview_title, preview_body, payload
         FROM approvals WHERE id = $1`,
      [result.approval!.id],
    );
    expect(approval?.status).toBe("pending");
    expect(approval?.tier).toBe(2);
    expect(approval?.action_type).toBe("worker.create");
    expect(approval?.preview_body).toContain("Remove:"); // R2: how to remove
    expect(approval?.payload.worker_id).toBe(result.worker.id);

    // Approving activates the worker (still dry-run).
    const decided = await decideApproval(result.approval!.id, owner, "approved");
    expect(decided.error).toBeUndefined();
    const after = await getWorker(result.worker.id);
    expect(after?.status).toBe("active");
    expect(after?.dry_run).toBe(true);

    await deleteWorker(result.worker.id);
  });

  it("rejecting a proposal retires the worker", async () => {
    const result = await handleCreateWorker(operator, { template: "watcher", name: `Watch ${RUN}` });
    if ("error" in result) return;
    expect(result.approval?.id).toBeTruthy();

    await decideApproval(result.approval!.id, owner, "rejected", "not needed");
    const after = await getWorker(result.worker.id);
    expect(after?.status).toBe("disabled");
    // No schedule was ever enabled.
    const sched = await queryOne<{ enabled: boolean }>(
      `SELECT enabled FROM schedules WHERE payload->>'worker_id' = $1`,
      [result.worker.id],
    );
    expect(sched?.enabled ?? false).toBe(false);
  });

  it("pause and resume toggle the schedule", async () => {
    const result = await handleCreateWorker(owner, { template: "cleanup", name: `Pause ${RUN}` });
    if ("error" in result) return;
    const id = result.worker.id;

    const paused = await pauseWorker(id);
    expect(paused?.status).toBe("paused");
    let sched = await queryOne<{ enabled: boolean }>(
      `SELECT enabled FROM schedules WHERE id = $1`,
      [result.worker.schedule_id!],
    );
    expect(sched?.enabled).toBe(false);

    const resumed = await resumeWorker(id);
    expect(resumed?.status).toBe("active");
    sched = await queryOne<{ enabled: boolean }>(
      `SELECT enabled FROM schedules WHERE id = $1`,
      [result.worker.schedule_id!],
    );
    expect(sched?.enabled).toBe(true);

    await deleteWorker(id);
    const gone = await getWorker(id);
    expect(gone?.status).toBe("disabled");
  });

  it("dry-run workers report without executing (R4)", async () => {
    const worker = await insertWorker({
      name: `Dry ${RUN}`,
      template: "cleanup",
      instruction: "Remove stale rows.",
      scheduleCron: "0 3 * * *",
      createdBy: owner.userId,
    });
    await activateWorker(worker.id);
    const detail = await workerRun(worker.id);
    expect(detail).toContain("dry-run");

    // Widen to live, then it actually runs the cleanup.
    await query(`UPDATE workers SET dry_run = FALSE WHERE id = $1`, [worker.id]);
    const live = await workerRun(worker.id);
    expect(live).toContain("sessions removed");

    // Non-active workers are skipped.
    await pauseWorker(worker.id);
    const skipped = await workerRun(worker.id);
    expect(skipped).toContain("paused");

    await deleteWorker(worker.id);
  });

  it("auto-disables after repeated failures (R6)", async () => {
    const worker = await insertWorker({
      name: `Fail ${RUN}`,
      template: "watcher",
      instruction: "Watch logs.",
      scheduleCron: "*/5 * * * *",
      createdBy: owner.userId,
    });

    for (let i = 0; i < MAX_WORKER_FAILURES; i++) {
      await recordWorkerFailure(worker.id);
    }
    const after = await getWorker(worker.id);
    expect(after?.status).toBe("disabled");

    // A success resets the counter before the threshold.
    const healthy = await insertWorker({
      name: `Healthy ${RUN}`,
      template: "watcher",
      instruction: "Watch logs.",
      scheduleCron: "*/5 * * * *",
      createdBy: owner.userId,
    });
    await recordWorkerFailure(healthy.id);
    await recordWorkerFailure(healthy.id);
    await recordWorkerSuccess(healthy.id);
    const reset = await getWorker(healthy.id);
    expect(reset?.failure_count).toBe(0);
    expect(reset?.status).toBe("proposed");

    await deleteWorker(healthy.id);
  });

  it("rejects unknown templates", async () => {
    const result = await handleCreateWorker(owner, { template: "mining" });
    expect("error" in result && result.error).toBe("unknown_template");
  });
});
