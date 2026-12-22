import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { ingestEvent, type IngestInput } from "../observability/ingest.js";
import {
  acknowledgeIncident,
  getIncident,
  incidentLogs,
  resolveIncident,
} from "../observability/incidents.js";
import { runMitigation, type MitigationAction } from "../observability/mitigate.js";
import { circuitOpen, resetFixAttempts } from "../observability/fix.js";
import { recheckAlerts } from "../observability/alerts.js";
import { isFlagEnabled, listFlags } from "../observability/flags.js";
import {
  listDeploys,
  registerDeploy,
  rollbackLastDeploy,
} from "../observability/deploys.js";

function adminIdentity(req: FastifyRequest) {
  const identity = requireIdentity(req);
  if (identity.platformRole !== "admin") {
    const err = new Error("admins only") as Error & { statusCode: number };
    err.statusCode = 403;
    throw err;
  }
  return identity;
}

function ownerIdentity(req: FastifyRequest) {
  const identity = requireIdentity(req);
  if (!identity.isOwner) {
    const err = new Error("owner only") as Error & { statusCode: number };
    err.statusCode = 403;
    throw err;
  }
  return identity;
}

const SEVERITIES = ["info", "minor", "major", "critical"];
const ACTIONS: MitigationAction[] = ["restart", "rollback", "flag_off"];

export async function observabilityRoutes(app: FastifyInstance): Promise<void> {
  // ------------------------------------------------------------------ ingest
  /**
   * Error/log ingestion (FR-16). Auth: INGEST_TOKEN bearer when configured,
   * otherwise an admin session (dev/tests). Never fails the reporter.
   */
  app.post("/api/ingest/errors", async (req, reply) => {
    const token = config.ingestToken;
    const header = req.headers.authorization ?? "";
    const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (token) {
      if (provided !== token) return reply.code(401).send({ error: "bad ingest token" });
    } else {
      try {
        adminIdentity(req);
      } catch {
        return reply.code(401).send({ error: "unauthorized" });
      }
    }

    const body = req.body as Partial<IngestInput> & { events?: IngestInput[] };
    const events: IngestInput[] = Array.isArray(body?.events)
      ? body.events
      : [{ ...(body as IngestInput) }];
    const accepted: unknown[] = [];
    let skipped = 0;
    for (const event of events.slice(0, 50)) {
      if (!event || typeof event.message !== "string") {
        skipped += 1;
        continue;
      }
      const result = await ingestEvent({
        ...event,
        source: event.source ?? "app",
        level: event.level ?? "error",
      });
      if (result) accepted.push(result);
      else skipped += 1;
    }
    return reply.code(202).send({ accepted: accepted.length, skipped, results: accepted });
  });

  // -------------------------------------------------------------- incidents
  app.get<{ Params: { id: string } }>("/api/incidents/:id", async (req, reply) => {
    adminIdentity(req);
    const incident = await getIncident(req.params.id);
    if (!incident) return reply.code(404).send({ error: "not_found" });
    const logs = await incidentLogs(incident.id, 50);
    const circuit = await circuitOpen(incident.id);
    return { incident, logs, circuit_open: circuit };
  });

  /** Raw events for one incident (console detail drawer). */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/incidents/:id/logs",
    async (req) => {
      adminIdentity(req);
      const limit = Number(req.query.limit ?? 50);
      return { logs: await incidentLogs(req.params.id, Number.isFinite(limit) ? limit : 50) };
    },
  );

  /** Ladder step 0: confirm the incident is real. */
  app.post<{ Params: { id: string } }>("/api/incidents/:id/ack", async (req, reply) => {
    const identity = adminIdentity(req);
    const result = await acknowledgeIncident(req.params.id, identity.name ?? "admin");
    if ("error" in result) {
      const code = result.error === "not_found" ? 404 : 409;
      return reply.code(code).send({ error: result.error });
    }
    return { incident: result.incident };
  });

  /** Ladder end: resolve + save the write-up to platform knowledge (T6.6). */
  app.post<{ Params: { id: string }; Body: { lessons?: unknown } }>(
    "/api/incidents/:id/resolve",
    async (req, reply) => {
      const identity = adminIdentity(req);
      const lessons = typeof req.body?.lessons === "string" ? req.body.lessons : undefined;
      const result = await resolveIncident(req.params.id, {
        lessons,
        actor: identity.name ?? "admin",
      });
      if ("error" in result) {
        const code = result.error === "not_found" ? 404 : 409;
        return reply.code(code).send({ error: result.error });
      }
      return { incident: result.incident };
    },
  );

  /** Mitigation ladder rung: restart | rollback | flag_off (FR-18). */
  app.post<{
    Params: { id: string };
    Body: { action?: unknown; flag_key?: unknown };
  }>("/api/incidents/:id/mitigate", async (req, reply) => {
    const identity = adminIdentity(req);
    const action = req.body?.action as MitigationAction;
    if (!ACTIONS.includes(action)) {
      return reply.code(400).send({ error: "action must be restart | rollback | flag_off" });
    }
    const flagKey = typeof req.body?.flag_key === "string" ? req.body.flag_key : undefined;
    const result = await runMitigation(req.params.id, {
      action,
      flag_key: flagKey,
      actor: identity.name ?? "admin",
    });
    if (!result.ok) {
      const code =
        result.error === "not_found"
          ? 404
          : result.error?.startsWith("cannot_mitigate")
            ? 409
            : 400;
      return reply.code(code).send({ error: result.error, detail: result.detail });
    }
    const incident = await getIncident(req.params.id);
    return { ok: true, detail: result.detail, incident };
  });

  /** Circuit breaker reset after the owner takes over (FR-19). */
  app.post<{ Params: { id: string } }>("/api/incidents/:id/reset-circuit", async (req, reply) => {
    const identity = ownerIdentity(req);
    const result = await resetFixAttempts(req.params.id, identity.name ?? "owner");
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true };
  });

  // ----------------------------------------------------------- alert rules
  app.get("/api/alert-rules", async (req) => {
    adminIdentity(req);
    const { rows } = await query(
      `SELECT id, name, enabled, min_severity, sources, in_app, email,
              cooldown_minutes, last_sent_at
         FROM alert_rules ORDER BY created_at`,
    );
    return { rules: rows };
  });

  app.post<{
    Body: {
      name?: unknown;
      min_severity?: unknown;
      sources?: unknown;
      in_app?: unknown;
      email?: unknown;
      cooldown_minutes?: unknown;
      enabled?: unknown;
    };
  }>("/api/alert-rules", async (req, reply) => {
    const identity = ownerIdentity(req);
    const b = req.body ?? {};
    const name = typeof b.name === "string" ? b.name.trim() : "";
    const minSeverity = typeof b.min_severity === "string" ? b.min_severity : "major";
    if (!name || name.length > 100) return reply.code(400).send({ error: "name required" });
    if (!SEVERITIES.includes(minSeverity)) {
      return reply.code(400).send({ error: "invalid min_severity" });
    }
    const sources = Array.isArray(b.sources)
      ? b.sources.filter((s): s is string => typeof s === "string").slice(0, 10)
      : [];
    const cooldown =
      typeof b.cooldown_minutes === "number" && b.cooldown_minutes >= 0
        ? Math.min(Math.floor(b.cooldown_minutes), 1440)
        : 30;
    const { rows } = await query(
      `INSERT INTO alert_rules (name, min_severity, sources, in_app, email, cooldown_minutes, enabled)
       VALUES ($1, $2, $3::text[], $4, $5, $6, $7) RETURNING *`,
      [
        name,
        minSeverity,
        sources,
        b.in_app !== false,
        b.email !== false,
        cooldown,
        b.enabled !== false,
      ],
    );
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "alert_rule.create",
      targetType: "alert_rule",
      targetId: rows[0]!.id,
      inputs: { name, min_severity: minSeverity, sources, cooldown_minutes: cooldown },
      result: "ok",
    });
    return reply.code(201).send({ rule: rows[0] });
  });

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>(
    "/api/alert-rules/:id",
    async (req, reply) => {
      const identity = ownerIdentity(req);
      const b = req.body ?? {};
      const fields: string[] = [];
      const values: unknown[] = [];
      const push = (col: string, val: unknown) => {
        values.push(val);
        fields.push(`${col} = $${values.length}`);
      };
      if (typeof b.enabled === "boolean") push("enabled", b.enabled);
      if (typeof b.min_severity === "string") {
        if (!SEVERITIES.includes(b.min_severity)) {
          return reply.code(400).send({ error: "invalid min_severity" });
        }
        push("min_severity", b.min_severity);
      }
      if (typeof b.cooldown_minutes === "number") {
        push("cooldown_minutes", Math.min(Math.max(Math.floor(b.cooldown_minutes), 0), 1440));
      }
      if (Array.isArray(b.sources)) {
        push(
          "sources",
          b.sources.filter((s): s is string => typeof s === "string").slice(0, 10),
        );
      }
      if (typeof b.in_app === "boolean") push("in_app", b.in_app);
      if (typeof b.email === "boolean") push("email", b.email);
      if (fields.length === 0) return reply.code(400).send({ error: "nothing to update" });
      values.push(req.params.id);
      const { rows } = await query(
        `UPDATE alert_rules SET ${fields.join(", ")}, updated_at = now()
          WHERE id = $${values.length} RETURNING *`,
        values,
      );
      if (rows.length === 0) return reply.code(404).send({ error: "not_found" });
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "alert_rule.update",
        targetType: "alert_rule",
        targetId: req.params.id,
        inputs: b,
        result: "ok",
      });
      return { rule: rows[0] };
    },
  );

  // ---------------------------------------------------------- feature flags
  app.get("/api/feature-flags", async (req) => {
    adminIdentity(req);
    const flags = await listFlags();
    // Show the implicit default too so the console can render known gates.
    const implicit = [{ key: "code_agent", enabled: await isFlagEnabled("code_agent") }];
    return { flags, implicit };
  });

  app.put<{ Params: { key: string }; Body: { enabled?: unknown; description?: unknown } }>(
    "/api/feature-flags/:key",
    async (req, reply) => {
      const identity = ownerIdentity(req);
      const key = req.params.key.trim();
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) {
        return reply.code(400).send({ error: "invalid flag key" });
      }
      if (typeof req.body?.enabled !== "boolean") {
        return reply.code(400).send({ error: "enabled must be boolean" });
      }
      const description =
        typeof req.body.description === "string" ? req.body.description.slice(0, 300) : "";
      await query(
        `INSERT INTO feature_flags (key, enabled, description, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               description = CASE WHEN EXCLUDED.description = '' THEN feature_flags.description
                                  ELSE EXCLUDED.description END,
               updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [key, req.body.enabled, description, identity.name ?? "owner"],
      );
      const { invalidateFlags } = await import("../observability/flags.js");
      invalidateFlags();
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "feature_flag.update",
        targetType: "feature_flag",
        targetId: key,
        inputs: { enabled: req.body.enabled },
        result: "ok",
      });
      const { rows } = await query("SELECT * FROM feature_flags WHERE key = $1", [key]);
      return { flag: rows[0] };
    },
  );

  // ---------------------------------------------------------------- deploys
  app.get("/api/deploys", async (req) => {
    adminIdentity(req);
    return { deploys: await listDeploys() };
  });

  app.post<{ Body: { sha?: unknown; ref?: unknown; notes?: unknown } }>(
    "/api/deploys",
    async (req, reply) => {
      const identity = adminIdentity(req);
      const sha = typeof req.body?.sha === "string" ? req.body.sha : "";
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) return reply.code(400).send({ error: "invalid sha" });
      try {
        const deploy = await registerDeploy({
          sha,
          ref: typeof req.body?.ref === "string" ? req.body.ref : undefined,
          notes: typeof req.body?.notes === "string" ? req.body.notes : undefined,
          createdBy: identity.name ?? "admin",
        });
        await audit({
          actorId: identity.userId,
          actorName: identity.name,
          action: "deploy.register",
          targetType: "deploy",
          targetId: deploy.id,
          inputs: { sha, ref: deploy.ref },
          result: "ok",
        });
        return reply.code(201).send({ deploy });
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  /** Roll back to the last known-good deploy (owner; FR-19). */
  app.post<{ Params: { id: string } }>("/api/deploys/:id/rollback", async (req, reply) => {
    const identity = ownerIdentity(req);
    const current = await queryOne<{ id: string }>(
      "SELECT id FROM deploys WHERE id = $1",
      [req.params.id],
    );
    if (!current) return reply.code(404).send({ error: "not_found" });
    const result = await rollbackLastDeploy({
      reason: "manual rollback",
      expectLiveId: req.params.id,
      actor: identity.name ?? "owner",
    });
    if ("error" in result) {
      const code = result.error === "not_found" ? 404 : 409;
      return reply.code(code).send({ error: result.error });
    }
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "deploy.rollback",
      targetType: "deploy",
      targetId: req.params.id,
      result: "ok",
      detail: result.detail,
    });
    return result;
  });

  /** Manual severity bump re-runs alert evaluation (FR-17). */
  app.post<{ Params: { id: string }; Body: { severity?: unknown } }>(
    "/api/incidents/:id/severity",
    async (req, reply) => {
      const identity = adminIdentity(req);
      const severity = req.body?.severity;
      if (typeof severity !== "string" || !SEVERITIES.includes(severity)) {
        return reply.code(400).send({ error: "invalid severity" });
      }
      const { rows } = await query(
        `UPDATE incidents SET severity = $2, updated_at = now()
          WHERE id = $1 RETURNING id`,
        [req.params.id, severity],
      );
      if (rows.length === 0) return reply.code(404).send({ error: "not_found" });
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "incident.severity",
        targetType: "incident",
        targetId: req.params.id,
        inputs: { severity },
        result: "ok",
      });
      await recheckAlerts(req.params.id);
      const incident = await getIncident(req.params.id);
      return { incident };
    },
  );
}
