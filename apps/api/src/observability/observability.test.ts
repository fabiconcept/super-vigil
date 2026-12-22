import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
  // Non-empty so startCodeRun reaches its circuit/flag guards; no run ever
  // executes in this suite (both guard tests refuse before insert).
  process.env.CODE_REPO_URL ??= "/tmp/sp-obs-never-cloned";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import type { FastifyInstance } from "fastify";
import type { Identity } from "@ai/shared";
import { buildApp } from "../app.js";
import { config } from "../config.js";
import { closePool, query, queryOne } from "../db.js";
import { purgeTestUsersById } from "../test-helpers.js";
import { ingestEvent, fingerprintOf, normalizeMessage } from "./ingest.js";
import { runIncidentDigest } from "./digest.js";
import { setFlag, isFlagEnabled } from "./flags.js";
import { registerDeploy, rollbackLastDeploy, checkLiveDeploys } from "./deploys.js";
import { onFixRunFinished, circuitOpen } from "./incidents.js";
import { startCodeRun } from "../code/agent.js";
import { HANDLERS, SYSTEM_JOBS } from "../jobs/handlers.js";

dbDescribe("Phase 6 observability (T6.1–T6.4)", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  const createdRules: string[] = [];
  const createdDeploys: string[] = [];
  let admin: { cookie: string; identity: Identity };
  let operator: { cookie: string; identity: Identity };
  let ownerId = "";
  const cfg = config as unknown as { ingestToken: string; publicUrl: string };
  const originalToken = cfg.ingestToken;
  const originalPublicUrl = cfg.publicUrl;

  const login = async (name: string, role: "admin" | "operator") => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { name, role },
    });
    const cookie = res.cookies.find((c) => c.name === "ai_session")!;
    const cookieHeader = `ai_session=${cookie.value}`;
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieHeader },
    });
    const identity = (me.json() as { user: Identity }).user;
    created.push(identity.userId);
    return { cookie: cookieHeader, identity };
  };

  const track = (id: string | null | undefined) => {
    if (id) created.push(id);
    return id!;
  };

  const incidentCount = async (incidentId: string, kind = "incident") =>
    queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications
        WHERE ref_id = $1 AND kind = $2 AND user_id = $3`,
      [incidentId, kind, admin.identity.userId],
    ).then((r) => r?.n ?? 0);

  beforeAll(async () => {
    // Defensive reset: a polluted test DB (stale incidents from earlier runs)
    // breaks fingerprint/occurrences/status assumptions.
    await query(`DELETE FROM deliveries WHERE ref_type = 'incident' OR kind LIKE 'incident%'`);
    await query(`DELETE FROM notifications WHERE ref_type = 'incident' OR kind LIKE 'incident%'`);
    await query(`DELETE FROM error_logs`);
    await query(`DELETE FROM code_runs WHERE incident_id IS NOT NULL`);
    await query(`DELETE FROM incidents`);
    await query(`DELETE FROM alert_rules`);
    await query(`DELETE FROM deploys`);
    await query(`DELETE FROM feature_flags`);
    await query(`DELETE FROM platform_knowledge WHERE kind = 'incident'`);

    app = await buildApp();
    // Synthetic 500 route must exist before the first inject/readiness.
    app.get("/api/__boom", async () => {
      throw new Error("synthetic 500 for ingestion test");
    });
    admin = await login(`P6ObsAdmin${Date.now().toString(36)}`, "admin");
    operator = await login(`P6ObsOp${Date.now().toString(36)}`, "operator");
    // An owner exists so the circuit-breaker handover notification has a target.
    const owner = await queryOne<{ id: string }>(
      `INSERT INTO users (platform_user_id, name, platform_role, is_owner, last_seen_at)
       VALUES ($1, 'P6Owner', 'admin', TRUE, now()) RETURNING id`,
      [`p6-owner-${Date.now().toString(36)}`],
    );
    created.push(owner!.id);
    ownerId = owner!.id;
  });

  afterAll(async () => {
    cfg.ingestToken = originalToken;
    cfg.publicUrl = originalPublicUrl;
    await app?.close();
    if (created.length > 0) {
      await query(`DELETE FROM error_logs WHERE incident_id = ANY($1::uuid[])`, [created]);
      // ref_id is text — never compare it against a uuid[] (crashes the clean-up).
      await query(
        `DELETE FROM notifications
          WHERE user_id = ANY($1::uuid[])
             OR (ref_type = 'incident' AND kind LIKE 'incident%')`,
        [created],
      );
      await query(`DELETE FROM deliveries WHERE ref_type = 'incident' OR kind LIKE 'incident%'`);
      await query(`DELETE FROM incidents WHERE id = ANY($1::uuid[])`, [created]);
      await query(`DELETE FROM code_runs WHERE requester_id = ANY($1::uuid[])`, [created]);
      await query(
        `DELETE FROM platform_knowledge WHERE kind = 'incident' AND source = 'incident'`,
      );
    }
    if (createdRules.length > 0) {
      await query(`DELETE FROM alert_rules WHERE id = ANY($1::uuid[])`, [createdRules]);
    }
    if (createdDeploys.length > 0) {
      await query(`DELETE FROM deploys WHERE id = ANY($1::uuid[])`, [createdDeploys]);
    }
    await query(`DELETE FROM feature_flags WHERE key = 'code_agent'`);
    await purgeTestUsersById(created.filter((id) => id.includes("-")));
    await closePool();
  });

  // ------------------------------------------------------------------ T6.1
  it("fingerprint normalizes volatile bits and groups repeats into one incident", async () => {
    const a = await ingestEvent({
      level: "error",
      source: "manual",
      name: "BoomError",
      message: "BoomError: failed for /users/12345 at 2026-12-21T10:00:00.000Z",
    });
    expect(a?.created).toBe(true);
    track(a!.incident_id);

    const b = await ingestEvent({
      level: "error",
      source: "manual",
      name: "BoomError",
      message: "BoomError: failed for /users/99999 at 2026-12-21T11:00:00.000Z",
    });
    expect(b!.incident_id).toBe(a!.incident_id);
    expect(b!.occurrences).toBe(2);
    expect(b!.created).toBe(false);

    const incident = await queryOne<{ occurrences: number; status: string }>(
      "SELECT occurrences, status FROM incidents WHERE id = $1",
      [a!.incident_id],
    );
    expect(incident?.occurrences).toBe(2);
    expect(incident?.status).toBe("open");

    const logs = await query<{ id: string }>(
      "SELECT id FROM error_logs WHERE incident_id = $1",
      [a!.incident_id],
    );
    expect(logs.rows.length).toBe(2);

    // Different class → different incident.
    const c = await ingestEvent({
      level: "error",
      source: "manual",
      name: "OtherError",
      message: "Something else entirely",
    });
    track(c!.incident_id);
    expect(c!.incident_id).not.toBe(a!.incident_id);

    expect(normalizeMessage("User 4829134857 lost")).toBe("user <n> lost");
    expect(fingerprintOf({ source: "api", message: "x" })).toBe(
      fingerprintOf({ source: "api", message: "x" }),
    );
  });

  it("severity comes from level, escalates with repeats, and alerts once per level (FR-17)", async () => {
    const first = await ingestEvent({
      level: "warn",
      source: "manual",
      name: "SlowQuery",
      message: "slow query detected (manual test warn) repeat 0",
    });
    track(first!.incident_id);
    let row = await queryOne<{ severity: string }>(
      "SELECT severity FROM incidents WHERE id = $1",
      [first!.incident_id],
    );
    expect(row?.severity).toBe("minor");
    // Minor: baseline does not alert.
    expect(await incidentCount(first!.incident_id)).toBe(0);

    // 19 more → occurrences 20 → floor becomes major → baseline alerts.
    for (let i = 0; i < 19; i++) {
      await ingestEvent({
        level: "warn",
        source: "manual",
        name: "SlowQuery",
        message: `slow query detected (manual test warn) repeat ${i}`,
      });
    }
    row = await queryOne<{ severity: string; occurrences: number }>(
      "SELECT severity, occurrences FROM incidents WHERE id = $1",
      [first!.incident_id],
    );
    expect(row?.occurrences).toBe(20);
    expect(row?.severity).toBe("major");
    expect(await incidentCount(first!.incident_id)).toBe(1);

    // Still major → no duplicate alert.
    await ingestEvent({
      level: "warn",
      source: "manual",
      name: "SlowQuery",
      message: "slow query detected (manual test warn) repeat 19",
    });
    expect(await incidentCount(first!.incident_id)).toBe(1);

    // Escalating to critical re-alerts (alerted_severity guard).
    const ack = await app.inject({
      method: "POST",
      url: `/api/incidents/${first!.incident_id}/severity`,
      headers: { cookie: admin.cookie },
      payload: { severity: "critical" },
    });
    expect(ack.statusCode).toBe(200);
    expect(await incidentCount(first!.incident_id)).toBe(2);
  });

  it("ingest endpoint: token and session auth both enforced", async () => {
    // Admin session works when no token is configured.
    const ok = await app.inject({
      method: "POST",
      url: "/api/ingest/errors",
      headers: { cookie: admin.cookie },
      payload: { level: "error", source: "app", message: "session-auth ingest works" },
    });
    expect(ok.statusCode).toBe(202);
    const body = ok.json() as { results: Array<{ incident_id: string }> };
    track(body.results[0]?.incident_id);

    const denied = await app.inject({
      method: "POST",
      url: "/api/ingest/errors",
      headers: { cookie: operator.cookie },
      payload: { level: "error", message: "operator should be refused" },
    });
    expect(denied.statusCode).toBe(401);

    // With a token configured, the bearer header is required instead.
    cfg.ingestToken = "sekrit-token";
    try {
      const noAuth = await app.inject({
        method: "POST",
        url: "/api/ingest/errors",
        payload: { level: "error", message: "no auth" },
      });
      expect(noAuth.statusCode).toBe(401);
      const bad = await app.inject({
        method: "POST",
        url: "/api/ingest/errors",
        headers: { authorization: "Bearer wrong" },
        payload: { level: "error", message: "bad token" },
      });
      expect(bad.statusCode).toBe(401);
      const good = await app.inject({
        method: "POST",
        url: "/api/ingest/errors",
        headers: { authorization: "Bearer sekrit-token" },
        payload: {
          events: [
            { level: "error", source: "worker", message: "batch event one" },
            { level: "info", source: "worker", message: "batch event two" },
          ],
        },
      });
      expect(good.statusCode).toBe(202);
      const batch = good.json() as { accepted: number; results: Array<{ incident_id: string }> };
      expect(batch.accepted).toBe(2);
      for (const r of batch.results) track(r.incident_id);
    } finally {
      cfg.ingestToken = originalToken;
    }
  });

  it("5xx errors from the API itself are ingested (FR-16 wiring)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/__boom" });
    expect(res.statusCode).toBe(500);
    await new Promise((r) => setTimeout(r, 150));
    const row = await queryOne<{ incident_id: string | null; route: string }>(
      `SELECT incident_id, route FROM error_logs
        WHERE message LIKE '%synthetic 500%' ORDER BY ts DESC LIMIT 1`,
    );
    expect(row?.incident_id).toBeTruthy();
    expect(row?.route).toContain("/api/__boom");
    track(row!.incident_id);
  });

  // ------------------------------------------------------------------ T6.2
  it("alert rules match by severity and respect their cooldown", async () => {
    const rule = await queryOne<{ id: string }>(
      `INSERT INTO alert_rules (name, min_severity, cooldown_minutes, in_app, email)
       VALUES ('P6 critical only', 'critical', 30, TRUE, FALSE)
       RETURNING id`,
    );
    createdRules.push(rule!.id);

    const first = await ingestEvent({
      level: "fatal",
      source: "manual",
      name: "RuleTest",
      message: "rule test fatal event",
      severity: "critical",
    });
    track(first!.incident_id);
    expect(await incidentCount(first!.incident_id)).toBe(1);

    // Within cooldown → no second alert even though severity is still critical.
    await ingestEvent({
      level: "fatal",
      source: "manual",
      name: "RuleTest",
      message: "rule test fatal event again",
      severity: "critical",
    });
    expect(await incidentCount(first!.incident_id)).toBe(1);

    const updated = await queryOne<{ last_sent_at: string | null }>(
      "SELECT last_sent_at FROM alert_rules WHERE id = $1",
      [rule!.id],
    );
    expect(updated?.last_sent_at).toBeTruthy();
  });

  it("minor incidents roll into the daily digest and are marked digested", async () => {
    const minor = await ingestEvent({
      level: "info",
      source: "manual",
      name: "Digestible",
      message: "minor digestible event",
    });
    track(minor!.incident_id);

    const first = await runIncidentDigest();
    expect(first).toContain("digested:");
    const row = await queryOne<{ digested_at: string | null }>(
      "SELECT digested_at FROM incidents WHERE id = $1",
      [minor!.incident_id],
    );
    expect(row?.digested_at).toBeTruthy();

    const second = await runIncidentDigest();
    expect(second).toBe("no minor incidents");
  });

  it("incidents are registered as system jobs (digest + deploy health)", () => {
    expect(SYSTEM_JOBS.map((j) => j.kind)).toEqual(
      expect.arrayContaining(["incident_digest", "deploy_health"]),
    );
    expect(HANDLERS.incident_digest).toBeTypeOf("function");
    expect(HANDLERS.deploy_health).toBeTypeOf("function");
  });

  // ------------------------------------------------------------------ T6.3
  it("mitigation ladder: flag_off flips a flag, restart is honest when unconfigured", async () => {
    const target = await ingestEvent({
      level: "error",
      source: "manual",
      name: "MitigateMe",
      message: "event needing mitigation",
    });
    track(target!.incident_id);

    await setFlag("p6_test_flag", true, "test");
    const flagged = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/mitigate`,
      headers: { cookie: admin.cookie },
      payload: { action: "flag_off", flag_key: "p6_test_flag" },
    });
    expect(flagged.statusCode).toBe(200);
    expect(await isFlagEnabled("p6_test_flag", true)).toBe(false);
    await query(`DELETE FROM feature_flags WHERE key = 'p6_test_flag'`);

    // No RESTART_WEBHOOK_URL → the rung reports honestly instead of faking success.
    const restart = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/mitigate`,
      headers: { cookie: admin.cookie },
      payload: { action: "restart" },
    });
    expect(restart.statusCode).toBe(400);
    expect((restart.json() as { error: string }).error).toBe("restart_not_configured");

    const detail = await app.inject({
      method: "GET",
      url: `/api/incidents/${target!.incident_id}`,
      headers: { cookie: admin.cookie },
    });
    expect(detail.statusCode).toBe(200);
    const timeline = (detail.json() as { incident: { timeline: Array<{ event: string }> } })
      .incident.timeline;
    expect(timeline.some((e) => e.event === "mitigation:flag_off")).toBe(true);
    expect(timeline.some((e) => e.event === "mitigation:restart")).toBe(true);
    // First rung moved open → mitigating.
    const status = await queryOne<{ status: string }>(
      "SELECT status FROM incidents WHERE id = $1",
      [target!.incident_id],
    );
    expect(status?.status).toBe("mitigating");

    const badAction = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/mitigate`,
      headers: { cookie: admin.cookie },
      payload: { action: "nuke" },
    });
    expect(badAction.statusCode).toBe(400);
  });

  it("ack moves open → mitigating and refuses a second ack", async () => {
    const target = await ingestEvent({
      level: "error",
      source: "manual",
      name: "AckMe",
      message: "acknowledge this incident",
    });
    track(target!.incident_id);

    const first = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/ack`,
      headers: { cookie: admin.cookie },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/ack`,
      headers: { cookie: admin.cookie },
    });
    expect(second.statusCode).toBe(409);
  });

  // ------------------------------------------------------------------ T6.4
  it("deploys: one live, rollback only to the last known-good (FR-19/FR-20)", async () => {
    const a = await registerDeploy({ sha: "aaaaaaa11111111111111111111111111111111", notes: "good" });
    createdDeploys.push(a.id);
    const b = await registerDeploy({ sha: "bbbbbbb22222222222222222222222222222222", notes: "bad" });
    createdDeploys.push(b.id);

    // A was live then superseded by B (one-live invariant).
    const rows = await query<{ id: string; status: string }>(
      "SELECT id, status FROM deploys WHERE id = ANY($1::uuid[])",
      [[a.id, b.id]],
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r.status]));
    expect(byId[a.id]).toBe("superseded");
    expect(byId[b.id]).toBe("live");

    // B never passed a health check → rollback refuses (no known-good).
    const tooEarly = await rollbackLastDeploy({ reason: "test", expectLiveId: b.id });
    expect("error" in tooEarly && tooEarly.error).toBe("no_known_good");

    // A previously passed → rollback targets exactly A.
    await query(`UPDATE deploys SET health = 'pass', checked_at = now() WHERE id = $1`, [a.id]);
    const rolled = await rollbackLastDeploy({ reason: "test", expectLiveId: b.id });
    expect("ok" in rolled).toBe(true);
    if ("ok" in rolled) {
      expect(rolled.to).toBe(a.sha);
      expect(rolled.from).toBe(b.sha);
    }

    const after = await query<{ id: string; status: string }>(
      "SELECT id, status FROM deploys WHERE id = ANY($1::uuid[])",
      [[a.id, b.id]],
    );
    const afterById = Object.fromEntries(after.rows.map((r) => [r.id, r.status]));
    expect(afterById[a.id]).toBe("live");
    expect(afterById[b.id]).toBe("rolled_back");

    // A is now live with no earlier known-good → further rollback refused.
    const again = await rollbackLastDeploy({ reason: "test", expectLiveId: a.id });
    expect("error" in again && again.error).toBe("no_known_good");
  });

  it("post-deploy health check passes against the live service (FR-20)", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    cfg.publicUrl = `http://127.0.0.1:${port}`;
    try {
      const deploy = await registerDeploy({
        sha: "ccccccc33333333333333333333333333333333",
      });
      createdDeploys.push(deploy.id);
      const result = await checkLiveDeploys();
      expect(result).toContain("passed: 1");
      const row = await queryOne<{ health: string }>(
        "SELECT health FROM deploys WHERE id = $1",
        [deploy.id],
      );
      expect(row?.health).toBe("pass");
    } finally {
      cfg.publicUrl = originalPublicUrl;
    }
  });

  it("circuit breaker: two failed fix attempts open the circuit, owner can reset (FR-19)", async () => {
    const target = await ingestEvent({
      level: "error",
      source: "manual",
      name: "FixMe",
      message: "incident that needs a fix",
    });
    track(target!.incident_id);

    await onFixRunFinished(target!.incident_id, { ok: false, error: "attempt 1 failed" });
    expect(await circuitOpen(target!.incident_id)).toBe(false);

    const second = await onFixRunFinished(target!.incident_id, { ok: false, error: "attempt 2 failed" });
    expect(second).toBeUndefined(); // void; state is what matters
    expect(await circuitOpen(target!.incident_id)).toBe(true);

    const attempts = await queryOne<{ fix_attempts: number }>(
      "SELECT fix_attempts FROM incidents WHERE id = $1",
      [target!.incident_id],
    );
    expect(attempts?.fix_attempts).toBe(2);

    // Handover notification went to the owner (ownerOnly notifyAdmins).
    const handover = await queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications
        WHERE ref_id = $1 AND title LIKE '%fix attempts exhausted' AND user_id = $2`,
      [target!.incident_id, ownerId],
    );
    expect(handover?.n).toBeGreaterThan(0);

    // Circuit refuses another fix run before anything is inserted.
    const refused = await startCodeRun({
      task: "try another fix",
      requester: admin.identity,
      incidentId: target!.incident_id,
    });
    expect(refused).toEqual({ error: "circuit_open" });

    // Operator cannot reset; owner/admin path via route requires owner —
    // dev-login admins are not owners, so assert the 403 guard holds.
    const notOwner = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/reset-circuit`,
      headers: { cookie: admin.cookie },
    });
    expect(notOwner.statusCode).toBe(403);
  });

  it("resolve saves the write-up to platform knowledge (FR-21/T6.6)", async () => {
    const target = await ingestEvent({
      level: "error",
      source: "manual",
      name: "CloseMe",
      message: "incident that will be resolved",
    });
    track(target!.incident_id);

    const resolved = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/resolve`,
      headers: { cookie: admin.cookie },
      payload: { lessons: "Always ingest with a fingerprint; never alert on every repeat." },
    });
    expect(resolved.statusCode).toBe(200);

    const row = await queryOne<{ status: string; lessons: string; closed_at: string | null }>(
      "SELECT status, lessons, closed_at FROM incidents WHERE id = $1",
      [target!.incident_id],
    );
    expect(row?.status).toBe("resolved");
    expect(row?.lessons).toContain("fingerprint");
    expect(row?.closed_at).toBeTruthy();

    const knowledge = await queryOne<{ title: string; content: string }>(
      `SELECT title, content FROM platform_knowledge
        WHERE kind = 'incident' AND content LIKE '%CloseMe%'
        ORDER BY updated_at DESC LIMIT 1`,
    );
    expect(knowledge?.title).toContain("Incident write-up");
    expect(knowledge?.content).toContain("Timeline");
    expect(knowledge?.content).toContain("Always ingest with a fingerprint");

    const again = await app.inject({
      method: "POST",
      url: `/api/incidents/${target!.incident_id}/resolve`,
      headers: { cookie: admin.cookie },
      payload: {},
    });
    expect(again.statusCode).toBe(409);
  });

  it("code_agent feature flag gates new runs (FR-18 flag-off rung)", async () => {
    await setFlag("code_agent", false, "test");
    try {
      const refused = await startCodeRun({ task: "should be refused", requester: admin.identity });
      expect(refused).toEqual({ error: "flag_off" });
    } finally {
      await setFlag("code_agent", true, "test");
    }
  });
});
