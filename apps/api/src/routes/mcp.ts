import type { FastifyInstance } from "fastify";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query } from "../db.js";
import { healthCheck, listServers, syncServerTools } from "../mcp/registry.js";
import { generateGuide } from "../mcp/guides.js";

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/mcp/servers", async (req) => {
    requireIdentity(req);
    return { servers: await listServers(true) };
  });

  app.get("/api/mcp/catalog", async (req) => {
    requireIdentity(req);
    const { rows } = await query("SELECT * FROM mcp_catalog ORDER BY name");
    return { catalog: rows };
  });

  /** Owner adds a catalog item (R1: the AI may only propose what is here). */
  app.post<{ Body: Record<string, unknown> }>("/api/mcp/catalog", async (req, reply) => {
    const identity = requireIdentity(req);
    if (!identity.isOwner) return reply.code(403).send({ error: "owner only" });
    const b = req.body ?? {};
    if (!b.slug || !b.name || !b.description || !b.risk_class) {
      return reply.code(400).send({ error: "slug, name, description, risk_class required" });
    }
    await query(
      `INSERT INTO mcp_catalog (slug, name, description, exposes_tools, touches_data, removal, risk_class, source_url, approved, approved_by, approved_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8, TRUE, $9, now())
       ON CONFLICT (slug) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description,
         exposes_tools = EXCLUDED.exposes_tools, touches_data = EXCLUDED.touches_data,
         removal = EXCLUDED.removal, risk_class = EXCLUDED.risk_class,
         source_url = EXCLUDED.source_url`,
      [
        b.slug,
        b.name,
        b.description,
        JSON.stringify(b.exposes_tools ?? []),
        b.touches_data ?? null,
        b.removal ?? null,
        b.risk_class,
        b.source_url ?? null,
        identity.userId,
      ],
    );
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "mcp.catalog.upsert",
      targetType: "mcp_catalog",
      targetId: String(b.slug),
      inputs: b,
      result: "ok",
    });
    return { ok: true };
  });

  /** Reconnects and refreshes a server's tool labels (health + sync). */
  app.post<{ Params: { name: string } }>("/api/mcp/servers/:name/sync", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
    try {
      const count = await syncServerTools(req.params.name);
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "mcp.server.sync",
        targetType: "mcp_server",
        targetId: req.params.name,
        result: "ok",
        detail: `${count} tools`,
      });
      return { ok: true, tools: count };
    } catch (err) {
      return reply.code(400).send({ error: String(err).slice(0, 300) });
    }
  });

  app.post<{ Params: { name: string } }>("/api/mcp/servers/:name/health", async (req) => {
    requireIdentity(req);
    const result = await healthCheck(req.params.name);
    return result;
  });

  /** Generates the plain-language usage guide for a server (FR-9 / T4.3). */
  app.post<{ Params: { name: string } }>("/api/mcp/servers/:name/guide", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
    const result = await generateGuide(req.params.name);
    if (!result) return reply.code(404).send({ error: "unknown server" });
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "mcp.guide.generate",
      targetType: "mcp_server",
      targetId: req.params.name,
      result: "ok",
      detail: result.source,
    });
    return result;
  });

  /** Tool label editing (risk tier / required role) — admins only. */
  app.patch<{ Params: { id: string }; Body: { risk_tier?: number; required_role?: string; enabled?: boolean } }>(
    "/api/mcp/tools/:id",
    async (req, reply) => {
      const identity = requireIdentity(req);
      if (identity.platformRole !== "admin") return reply.code(403).send({ error: "admins only" });
      const b = req.body ?? {};
      const before = await query("SELECT * FROM mcp_tools WHERE id = $1", [req.params.id]);
      if (before.rows.length === 0) return reply.code(404).send({ error: "not_found" });
      await query(
        `UPDATE mcp_tools SET
           risk_tier = COALESCE($2, risk_tier),
           required_role = COALESCE($3, required_role),
           enabled = COALESCE($4, enabled),
           updated_at = now()
         WHERE id = $1`,
        [
          req.params.id,
          b.risk_tier ?? null,
          b.required_role ?? null,
          b.enabled ?? null,
        ],
      );
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "mcp.tool.update",
        targetType: "mcp_tool",
        targetId: req.params.id,
        inputs: b,
        beforeValues: before.rows[0],
        result: "ok",
      });
      return { ok: true };
    },
  );
}
