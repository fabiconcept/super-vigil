import type { FastifyInstance } from "fastify";
import type { ThreadDto } from "@ai/shared";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query } from "../db.js";
import {
  authorizeThread,
  ensurePersonalThread,
  ensureSharedThread,
  getThread,
} from "../chat/service.js";
import { rollbackSummary } from "../chat/compaction.js";

export async function threadRoutes(app: FastifyInstance): Promise<void> {
  /** Threads visible to this person (personal + ops for admins + overseer for owner). */
  app.get<{ Querystring: { archived?: string } }>(
    "/api/threads",
    async (req) => {
      const identity = requireIdentity(req);
      const kinds = ["personal"];
      if (identity.platformRole === "admin") kinds.push("ops");
      if (identity.isOwner) kinds.push("overseer");
      const includeArchived = req.query.archived === "1";

      const shared = kinds.filter((k) => k !== "personal");
      const sharedIds: Record<string, string> = {};
      for (const kind of shared) {
        sharedIds[kind] = await ensureSharedThread(kind as "ops" | "overseer");
      }

      const { rows } = await query<ThreadDto & { message_count: string }>(
        `SELECT t.id, t.kind, t.user_id, t.title, t.summary, t.updated_at,
                (SELECT count(*) FROM messages m WHERE m.thread_id = t.id AND m.role IN ('user','assistant'))::text AS message_count
           FROM threads t
          WHERE ((t.kind = 'personal' AND t.user_id = $1)
                 OR (t.kind = ANY($2::text[]) AND t.user_id IS NULL))
            AND ($3 OR t.archived = FALSE)
          ORDER BY t.updated_at DESC`,
        [
          identity.userId,
          shared,
          includeArchived,
        ],
      );
      return {
        threads: rows.map((r) => ({
          ...r,
          message_count: Number(r.message_count),
        })),
        personal_thread_id: await ensurePersonalThread(identity),
      };
    },
  );

  app.post<{ Body: { kind?: string } }>("/api/threads", async (req, reply) => {
    const identity = requireIdentity(req);
    const kind = req.body?.kind ?? "personal";
    if (kind === "personal") {
      return { thread_id: await ensurePersonalThread(identity) };
    }
    if (kind === "ops" && identity.platformRole !== "admin") {
      return reply.code(403).send({ error: "admins only" });
    }
    if (kind === "overseer" && !identity.isOwner) {
      return reply.code(403).send({ error: "owner only" });
    }
    if (kind !== "ops" && kind !== "overseer") {
      return reply.code(400).send({ error: "unknown_kind" });
    }
    return { thread_id: await ensureSharedThread(kind) };
  });

  app.get<{ Params: { id: string } }>("/api/threads/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    const thread = await getThread(req.params.id);
    if (!thread) return reply.code(404).send({ error: "not_found" });
    authorizeThread(thread, identity);
    const messages = await query(
      `SELECT id, seq, role, content, tool_name, model, created_at
         FROM messages WHERE thread_id = $1 ORDER BY seq`,
      [thread.id],
    );
    return { thread, messages: messages.rows };
  });

  /**
   * Message archive browsing (T2.1): keyword search inside one thread, or
   * plain pagination with ?before=<seq>. Raw history is never deleted.
   */
  app.get<{
    Params: { id: string };
    Querystring: { q?: string; before?: string; limit?: string };
  }>("/api/threads/:id/messages", async (req, reply) => {
    const identity = requireIdentity(req);
    const thread = await getThread(req.params.id);
    if (!thread) return reply.code(404).send({ error: "not_found" });
    authorizeThread(thread, identity);

    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const q = req.query.q?.trim();
    if (q) {
      const { rows } = await query(
        `SELECT id, seq, role, content, tool_name, model, created_at,
                ts_rank_cd(search_tsv, plainto_tsquery('english', $2)) AS rank
           FROM messages
          WHERE thread_id = $1 AND search_tsv @@ plainto_tsquery('english', $2)
          ORDER BY rank DESC, seq DESC
          LIMIT $3`,
        [thread.id, q, limit],
      );
      return { messages: rows, query: q };
    }
    const before = req.query.before;
    const { rows } = await query(
      before
        ? `SELECT id, seq, role, content, tool_name, model, created_at
             FROM messages WHERE thread_id = $1 AND seq < $2
            ORDER BY seq DESC LIMIT $3`
        : `SELECT id, seq, role, content, tool_name, model, created_at
             FROM messages WHERE thread_id = $1
            ORDER BY seq DESC LIMIT $2`,
      before ? [thread.id, before, limit] : [thread.id, limit],
    );
    return { messages: rows.reverse(), query: null };
  });

  /** Cross-thread search over the threads this person can see (T2.1). */
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/search",
    async (req) => {
      const identity = requireIdentity(req);
      const q = req.query.q?.trim();
      if (!q) return { results: [] };
      const limit = Math.min(Number(req.query.limit) || 20, 50);
      const kinds = ["personal"];
      if (identity.platformRole === "admin") kinds.push("ops");
      if (identity.isOwner) kinds.push("overseer");
      const { rows } = await query(
        `SELECT m.id, m.thread_id, m.seq, m.role, m.content, m.created_at,
                t.kind AS thread_kind, t.title AS thread_title, t.user_id AS thread_user,
                ts_rank_cd(m.search_tsv, plainto_tsquery('english', $2)) AS rank
           FROM messages m
           JOIN threads t ON t.id = m.thread_id
          WHERE (t.kind = 'personal' AND t.user_id = $1)
             OR (t.kind = ANY($3::text[]) AND t.user_id IS NULL)
          ORDER BY m.search_tsv @@ plainto_tsquery('english', $2) DESC,
                  rank DESC, m.created_at DESC
          LIMIT $4`,
        [identity.userId, q, kinds.filter((k) => k !== "personal"), limit],
      );
      return {
        results: rows.map((r) => ({
          ...r,
          snippet: String(r.content).slice(0, 300),
          content: undefined,
        })),
        query: q,
      };
    },
  );

  /** Restore an archived personal thread (T2.1). */
  app.post<{ Params: { id: string } }>(
    "/api/threads/:id/restore",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const thread = await getThread(req.params.id);
      if (!thread) return reply.code(404).send({ error: "not_found" });
      authorizeThread(thread, identity);
      if (thread.kind !== "personal") {
        return reply.code(403).send({ error: "shared threads are never archived" });
      }
      await query("UPDATE threads SET archived = FALSE WHERE id = $1", [
        thread.id,
      ]);
      await audit({
        actorId: identity.userId,
        actorName: identity.name,
        action: "thread.restore",
        targetType: "thread",
        targetId: thread.id,
        result: "ok",
      });
      return { ok: true };
    },
  );

  /** Versioned summaries (T2.2): list what compaction produced. */
  app.get<{ Params: { id: string } }>(
    "/api/threads/:id/summaries",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const thread = await getThread(req.params.id);
      if (!thread) return reply.code(404).send({ error: "not_found" });
      authorizeThread(thread, identity);
      const { rows } = await query(
        `SELECT version, summary, covers_up_to_seq, created_at, created_by
           FROM thread_summaries WHERE thread_id = $1 ORDER BY version DESC`,
        [thread.id],
      );
      return {
        current_version: rows[0]?.version ?? 0,
        current_summary: thread.summary,
        summaries: rows,
      };
    },
  );

  /** Roll back to an earlier summary version (T2.2). */
  app.post<{ Params: { id: string }; Body: { version?: number } }>(
    "/api/threads/:id/summaries/rollback",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const thread = await getThread(req.params.id);
      if (!thread) return reply.code(404).send({ error: "not_found" });
      authorizeThread(thread, identity);
      const version = Number(req.body?.version);
      if (!Number.isInteger(version) || version < 0) {
        return reply.code(400).send({ error: "version_required" });
      }
      try {
        const summary = await rollbackSummary(thread.id, version);
        await audit({
          actorId: identity.userId,
          actorName: identity.name,
          action: "thread.summary_rollback",
          targetType: "thread",
          targetId: thread.id,
          result: "ok",
          detail: `version=${version}`,
        });
        return { ok: true, version, summary };
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) {
          return reply.code(404).send({ error: "summary_version_not_found" });
        }
        throw err;
      }
    },
  );
}
