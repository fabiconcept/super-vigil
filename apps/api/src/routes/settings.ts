import type { FastifyInstance } from "fastify";
import type { SettingsDocs } from "@ai/shared";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query } from "../db.js";
import { invalidateKillSwitch, isKillSwitchOn, setKillSwitch } from "../killswitch.js";
import {
  DEFAULT_SETTINGS,
  getSetting,
  invalidateSettingsCache,
  updateSetting,
} from "../settings.js";

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  /** Full settings view (models, budget, approvals, auto-merge). */
  app.get("/api/settings", async (req) => {
    const identity = requireIdentity(req);
    const [models, budget, approvals, auto_merge] = await Promise.all([
      getSetting("models"),
      getSetting("budget"),
      getSetting("approvals"),
      getSetting("auto_merge"),
    ]);
    return {
      settings: { models, budget, approvals, auto_merge },
      defaults: DEFAULT_SETTINGS,
      editable: identity.isOwner,
    };
  });

  app.patch<{ Body: Partial<Record<keyof SettingsDocs, unknown>> }>(
    "/api/settings",
    async (req, reply) => {
      const identity = requireIdentity(req);
      if (!identity.isOwner) return reply.code(403).send({ error: "owner only" });
      const allowed = ["models", "budget", "approvals", "auto_merge"] as const;
      const changed: string[] = [];
      for (const key of allowed) {
        const value = req.body?.[key];
        if (value === undefined) continue;
        const before = await getSetting(key);
        // Never let the AI-side settings widen its own permissions.
        if (key === "approvals") {
          const next = value as SettingsDocs["approvals"];
          if (typeof next?.level_direction !== "string") {
            return reply.code(400).send({ error: "invalid approvals payload" });
          }
        }
        if (key === "auto_merge") {
          const next = value as SettingsDocs["auto_merge"];
          const freezeOk =
            next?.freeze === undefined ||
            (typeof next.freeze === "object" &&
              next.freeze !== null &&
              (next.freeze.start === null || typeof next.freeze.start === "string") &&
              (next.freeze.end === null || typeof next.freeze.end === "string"));
          if (typeof next?.enabled !== "boolean" || !freezeOk) {
            return reply.code(400).send({ error: "invalid auto_merge payload" });
          }
          if (next.freeze === undefined) next.freeze = { start: null, end: null };
        }
        await updateSetting(key, value as never, identity.userId);
        await audit({
          actorId: identity.userId,
          actorName: identity.name,
          action: "settings.update",
          targetType: "settings",
          targetId: key,
          inputs: value,
          beforeValues: before,
          result: "ok",
        });
        changed.push(key);
      }
      invalidateSettingsCache();
      return { ok: true, changed };
    },
  );
}

export async function killSwitchRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/kill-switch", async (req) => {
    requireIdentity(req);
    return { enabled: await isKillSwitchOn() };
  });

  app.post<{ Body: { enabled?: boolean; reason?: string } }>(
    "/api/kill-switch",
    async (req, reply) => {
      const identity = requireIdentity(req);
      // Only the owner may flip the switch (PRD §8: the AI never touches it).
      if (!identity.isOwner) return reply.code(403).send({ error: "owner only" });
      const enabled = Boolean(req.body?.enabled);
      const before = await isKillSwitchOn();
      await setKillSwitch(enabled, identity.userId, req.body?.reason);
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: enabled ? "kill_switch.on" : "kill_switch.off",
        targetType: "kill_switch",
        inputs: { reason: req.body?.reason },
        beforeValues: { enabled: before },
        result: "ok",
      });
      invalidateKillSwitch();
      return { enabled };
    },
  );
}

export async function opsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/incidents", async (req) => {
    requireIdentity(req);
    const { rows } = await query(
      `SELECT id, fingerprint, title, severity, status, source, occurrences,
              detected_at, last_seen_at, mitigated_at, closed_at, fix_attempts, pr_url
         FROM incidents ORDER BY detected_at DESC LIMIT 100`,
    );
    return { incidents: rows };
  });

  app.get("/api/jobs", async (req) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return { jobs: [] };
    const { rows } = await query(
      `SELECT id, kind, name, run_at, status, attempts, max_attempts, last_error,
              recurring, schedule, cost_usd, created_at, finished_at
         FROM jobs ORDER BY run_at DESC LIMIT 100`,
    );
    return { jobs: rows };
  });

  app.get("/api/health", async () => {
    const kill = await isKillSwitchOn();
    return { ok: true, kill_switch: kill, service: "ai-platform", version: "0.1.0" };
  });
}
