import type { FastifyInstance } from "fastify";
import { requireIdentity } from "../auth.js";
import { query } from "../db.js";
import { spendSummary } from "../usage.js";

export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { action?: string; limit?: string; offset?: string } }>(
    "/api/audit",
    async (req) => {
      const identity = requireIdentity(req);
      if (identity.platformRole !== "admin") {
        return { error: "admins only", entries: [] };
      }
      const limit = Math.min(Number(req.query.limit ?? 100), 500);
      const offset = Number(req.query.offset ?? 0);
      const params: unknown[] = [];
      let where = "";
      if (req.query.action) {
        params.push(`${req.query.action}%`);
        where = `WHERE action LIKE $1`;
      }
      params.push(limit, offset);
      const { rows } = await query(
        `SELECT id, at, actor_id, actor_name, on_behalf_of, action, target_type, target_id,
                inputs, before_values, result, detail, thread_id
           FROM audit_log ${where}
          ORDER BY at DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      const countParams = req.query.action ? [`${req.query.action}%`] : [];
      const total = await query<{ count: string }>(
        `SELECT count(*)::text AS count FROM audit_log ${where}`,
        countParams,
      );
      return { entries: rows, total: Number(total.rows[0]?.count ?? 0) };
    },
  );
}

export async function spendRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/spend", async (req) => {
    requireIdentity(req);
    const summary = await spendSummary();
    const alerts = await query(
      `SELECT id, at, percent, acknowledged_at FROM budget_alerts
        ORDER BY at DESC LIMIT 20`,
    );
    const recent = await query(
      `SELECT id, at, role, provider, model, category, input_tokens, output_tokens, cost_usd, status
         FROM usage ORDER BY at DESC LIMIT 50`,
    );
    return { summary, alerts: alerts.rows, recent: recent.rows };
  });
}

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { limit?: string } }>("/api/notifications", async (req) => {
    const identity = requireIdentity(req);
    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    const { rows } = await query(
      `SELECT id, created_at, read_at, kind, title, body, severity, ref_type, ref_id
         FROM notifications WHERE user_id = $1
        ORDER BY created_at DESC LIMIT $2`,
      [identity.userId, limit],
    );
    return { notifications: rows };
  });

  app.post<{ Body: { ids?: string[] } }>("/api/notifications/read", async (req) => {
    const identity = requireIdentity(req);
    const ids = req.body?.ids;
    if (ids?.length) {
      await query(
        "UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[])",
        [identity.userId, ids],
      );
    } else {
      await query(
        "UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL",
        [identity.userId],
      );
    }
    return { ok: true };
  });
}
