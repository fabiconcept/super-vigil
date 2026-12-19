import type { FastifyInstance } from "fastify";
import { requireIdentity } from "../auth.js";
import {
  acknowledgeReminder,
  cancelReminder,
  createReminder,
  listReminders,
  snoozeReminder,
} from "../scheduling/reminders.js";

/**
 * FR-22/FR-23: the recipient's own reminders — list, create manually,
 * snooze, acknowledge, cancel. Everything is scoped to the session user.
 */
export async function reminderRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { status?: string } }>("/api/reminders", async (req) => {
    const identity = requireIdentity(req);
    const reminders = await listReminders(identity.userId, { status: req.query.status });
    return { reminders };
  });

  app.post<{ Body: { text?: string; due_at?: string } }>(
    "/api/reminders",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const text = req.body?.text?.trim();
      const dueAt = req.body?.due_at;
      if (!text || !dueAt) return reply.code(400).send({ error: "text_and_due_at_required" });
      try {
        const reminder = await createReminder({
          userId: identity.userId,
          text,
          dueAt,
          createdBy: identity.userId,
          actorName: identity.name,
        });
        return { reminder };
      } catch (err) {
        return reply
          .code(400)
          .send({ error: err instanceof Error ? err.message.slice(0, 200) : "invalid" });
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { minutes?: number } }>(
    "/api/reminders/:id/snooze",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const result = await snoozeReminder(req.params.id, identity.userId, req.body?.minutes ?? 10);
      if (result.error) return reply.code(result.error === "not_found" ? 404 : 409).send({ error: result.error });
      return { reminder: result.reminder };
    },
  );

  app.post<{ Params: { id: string } }>("/api/reminders/:id/ack", async (req, reply) => {
    const identity = requireIdentity(req);
    const result = await acknowledgeReminder(req.params.id, identity.userId);
    if (result.error) return reply.code(result.error === "not_found" ? 404 : 409).send({ error: result.error });
    return { reminder: result.reminder };
  });

  app.delete<{ Params: { id: string } }>("/api/reminders/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    const result = await cancelReminder(req.params.id, identity.userId);
    if (result.error) return reply.code(result.error === "not_found" ? 404 : 409).send({ error: result.error });
    return { reminder: result.reminder };
  });
}
