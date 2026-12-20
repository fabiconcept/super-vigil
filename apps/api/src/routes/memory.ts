import type { FastifyInstance } from "fastify";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { PRIVACY_NOTICE } from "../chat/context.js";
import { completeOnboardingTask } from "../onboarding/checklist.js";

const MEMORY_KINDS = ["preference", "fact", "recurring", "onboarding", "note"];
const KNOWLEDGE_KINDS = ["runbook", "incident", "decision", "doc", "digest", "map"];

/**
 * Memory layers 3 and 4 (PRD §7): a person's own editable, forgettable
 * memory notes, and the shared platform knowledge the agents read.
 */
export async function memoryRoutes(app: FastifyInstance): Promise<void> {
  // ── User memory (always scoped to the signed-in person) ────────────────

  app.get("/api/memory", async (req) => {
    const identity = requireIdentity(req);
    const { rows } = await query(
      `SELECT id, kind, content, pinned, created_at, updated_at, forgotten_at
         FROM user_memory WHERE user_id = $1
        ORDER BY pinned DESC, updated_at DESC`,
      [identity.userId],
    );
    return { memory: rows, privacy_notice: PRIVACY_NOTICE };
  });

  app.post<{ Body: { kind?: string; content?: string; pinned?: boolean } }>(
    "/api/memory",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const kind = req.body?.kind ?? "note";
      const content = req.body?.content?.trim();
      if (!MEMORY_KINDS.includes(kind)) {
        return reply.code(400).send({ error: "unknown_kind" });
      }
      if (!content || content.length > 2000) {
        return reply.code(400).send({ error: "content_required" });
      }
      const { rows } = await query(
        `INSERT INTO user_memory (user_id, kind, content, pinned)
         VALUES ($1, $2, $3, $4) RETURNING id, kind, content, pinned, created_at, updated_at`,
        [identity.userId, kind, content, req.body?.pinned === true],
      );
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "memory.create",
        targetType: "user_memory",
        targetId: rows[0]!.id,
        result: "ok",
      });
      // FR-29: teaching the assistant something is a starter task.
      void completeOnboardingTask(identity.userId, "save_memory");
      return { memory: rows[0] };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { content?: string; pinned?: boolean };
  }>("/api/memory/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    const existing = await queryOne<{ id: string; content: string }>(
      "SELECT id, content FROM user_memory WHERE id = $1 AND user_id = $2",
      [req.params.id, identity.userId],
    );
    if (!existing) return reply.code(404).send({ error: "not_found" });

    const content = req.body?.content?.trim();
    if (content !== undefined && (!content || content.length > 2000)) {
      return reply.code(400).send({ error: "content_required" });
    }
    const { rows } = await query(
      `UPDATE user_memory
          SET content = COALESCE($3, content),
              pinned = COALESCE($4, pinned),
              updated_at = now()
        WHERE id = $1 AND user_id = $2
        RETURNING id, kind, content, pinned, created_at, updated_at`,
      [
        req.params.id,
        identity.userId,
        content ?? null,
        typeof req.body?.pinned === "boolean" ? req.body.pinned : null,
      ],
    );
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "memory.update",
      targetType: "user_memory",
      targetId: req.params.id,
      result: "ok",
      beforeValues: { content: existing.content },
    });
    return { memory: rows[0] };
  });

  /** "Forget this" (PRD §7): soft delete, dropped from the model's context. */
  app.post<{ Params: { id: string } }>(
    "/api/memory/:id/forget",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const { rowCount } = await query(
        `UPDATE user_memory SET forgotten_at = now(), updated_at = now()
          WHERE id = $1 AND user_id = $2 AND forgotten_at IS NULL`,
        [req.params.id, identity.userId],
      );
      if (!rowCount) return reply.code(404).send({ error: "not_found" });
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "memory.forget",
        targetType: "user_memory",
        targetId: req.params.id,
        result: "ok",
      });
      return { ok: true };
    },
  );

  // ── Platform knowledge (shared; writes are admin-only) ─────────────────

  app.get<{ Querystring: { q?: string; kind?: string; limit?: string } }>(
    "/api/knowledge",
    async (req) => {
      requireIdentity(req);
      const q = req.query.q?.trim();
      const kind = req.query.kind?.trim();
      const limit = Math.min(Number(req.query.limit) || 30, 100);
      const filters: string[] = [];
      const params: unknown[] = [];
      if (q) {
        params.push(q);
        filters.push(`search_tsv @@ plainto_tsquery('english', $${params.length})`);
      }
      if (kind && KNOWLEDGE_KINDS.includes(kind)) {
        params.push(kind);
        filters.push(`kind = $${params.length}`);
      }
      params.push(limit);
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const { rows } = await query(
        `SELECT id, kind, title, content, tags, source, created_at, updated_at
           FROM platform_knowledge ${where}
          ORDER BY updated_at DESC LIMIT $${params.length}`,
        params,
      );
      return { knowledge: rows };
    },
  );

  app.post<{
    Body: { kind?: string; title?: string; content?: string; tags?: string[]; source?: string };
  }>("/api/knowledge", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") {
      return reply.code(403).send({ error: "admins only" });
    }
    const kind = req.body?.kind ?? "doc";
    const title = req.body?.title?.trim();
    const content = req.body?.content?.trim();
    if (!KNOWLEDGE_KINDS.includes(kind) || !title || !content) {
      return reply.code(400).send({ error: "kind_title_content_required" });
    }
    const tags = Array.isArray(req.body?.tags)
      ? req.body.tags.filter((t) => typeof t === "string").slice(0, 20)
      : [];
    const { rows } = await query(
      `INSERT INTO platform_knowledge (kind, title, content, tags, source)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, kind, title, content, tags, source, created_at, updated_at`,
      [kind, title, content, tags, req.body?.source ?? "console"],
    );
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "knowledge.create",
      targetType: "platform_knowledge",
      targetId: rows[0]!.id,
      result: "ok",
    });
    return { knowledge: rows[0] };
  });

  app.patch<{
    Params: { id: string };
    Body: { title?: string; content?: string; tags?: string[] };
  }>("/api/knowledge/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    if (identity.platformRole !== "admin") {
      return reply.code(403).send({ error: "admins only" });
    }
    const existing = await queryOne<{ title: string; content: string }>(
      "SELECT title, content FROM platform_knowledge WHERE id = $1",
      [req.params.id],
    );
    if (!existing) return reply.code(404).send({ error: "not_found" });
    const title = req.body?.title?.trim();
    const content = req.body?.content?.trim();
    if ((title !== undefined && !title) || (content !== undefined && !content)) {
      return reply.code(400).send({ error: "empty_field" });
    }
    const { rows } = await query(
      `UPDATE platform_knowledge
          SET title = COALESCE($2, title),
              content = COALESCE($3, content),
              tags = COALESCE($4::text[], tags),
              updated_at = now()
        WHERE id = $1
        RETURNING id, kind, title, content, tags, source, created_at, updated_at`,
      [
        req.params.id,
        title ?? null,
        content ?? null,
        Array.isArray(req.body?.tags)
          ? req.body.tags.filter((t) => typeof t === "string").slice(0, 20)
          : null,
      ],
    );
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "knowledge.update",
      targetType: "platform_knowledge",
      targetId: req.params.id,
      result: "ok",
      beforeValues: { title: existing.title, content: existing.content },
    });
    return { knowledge: rows[0] };
  });

  app.delete<{ Params: { id: string } }>(
    "/api/knowledge/:id",
    async (req, reply) => {
      const identity = requireIdentity(req);
      if (identity.platformRole !== "admin") {
        return reply.code(403).send({ error: "admins only" });
      }
      const { rowCount } = await query(
        "DELETE FROM platform_knowledge WHERE id = $1",
        [req.params.id],
      );
      if (!rowCount) return reply.code(404).send({ error: "not_found" });
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "knowledge.delete",
        targetType: "platform_knowledge",
        targetId: req.params.id,
        result: "ok",
      });
      return { ok: true };
    },
  );
}
