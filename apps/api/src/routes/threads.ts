import type { FastifyInstance } from "fastify";
import type { ThreadDto } from "@ai/shared";
import { requireIdentity } from "../auth.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { authorizeThread, ensurePersonalThread, getThread } from "../chat/service.js";

export async function threadRoutes(app: FastifyInstance): Promise<void> {
  /** Threads visible to this person (personal + ops for admins + overseer for owner). */
  app.get("/api/threads", async (req) => {
    const identity = requireIdentity(req);
    const kinds = ["personal"];
    if (identity.platformRole === "admin") kinds.push("ops");
    if (identity.isOwner) kinds.push("overseer");

    const { rows } = await query<ThreadDto & { message_count: string }>(
      `SELECT t.id, t.kind, t.user_id, t.title, t.summary, t.updated_at,
              (SELECT count(*) FROM messages m WHERE m.thread_id = t.id AND m.role IN ('user','assistant'))::text AS message_count
         FROM threads t
        WHERE (t.kind = 'personal' AND t.user_id = $1)
           OR (t.kind = ANY($2::text[]) AND t.user_id IS NULL)
        ORDER BY t.updated_at DESC`,
      [identity.userId, kinds.filter((k) => k !== "personal")],
    );
    return {
      threads: rows.map((r) => ({
        ...r,
        message_count: Number(r.message_count),
      })),
      personal_thread_id: await ensurePersonalThread(identity),
    };
  });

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
    const existing = await queryOne<{ id: string }>(
      "SELECT id FROM threads WHERE kind = $1",
      [kind],
    );
    if (existing) return { thread_id: existing.id };
    const { rows } = await query<{ id: string }>(
      "INSERT INTO threads (kind, title) VALUES ($1, $2) RETURNING id",
      [kind, kind === "ops" ? "Ops" : "Overseer"],
    );
    return { thread_id: rows[0]!.id };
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

  app.delete<{ Params: { id: string } }>("/api/threads/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    const thread = await getThread(req.params.id);
    if (!thread) return reply.code(404).send({ error: "not_found" });
    authorizeThread(thread, identity);
    if (thread.kind !== "personal") {
      return reply.code(403).send({ error: "shared threads cannot be deleted" });
    }
    await query("UPDATE threads SET archived = TRUE WHERE id = $1", [thread.id]);
    await audit({
      actorId: identity.userId,
      actorName: identity.name,
      action: "thread.archive",
      targetType: "thread",
      targetId: thread.id,
      result: "ok",
    });
    return { ok: true };
  });
}
