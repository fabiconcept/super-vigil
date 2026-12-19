import type { FastifyInstance, FastifyReply } from "fastify";
import { requireIdentity } from "../auth.js";
import { runChatTurn } from "../chat/service.js";
import type { SseEvent } from "@ai/shared";

function writeEvent(reply: FastifyReply, event: SseEvent): void {
  reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
}

/**
 * POST /api/threads/:id/chat — streaming chat turn (SSE over POST).
 * The console reads the body with fetch; the platform widget uses the same
 * endpoint with a platform bearer token.
 */
export async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string }; Body: { message?: string } }>(
    "/api/threads/:id/chat",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const text = req.body?.message ?? "";
      const threadId = req.params.id;

      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...(configCorsOrigin(req.headers.origin) ? { "access-control-allow-origin": configCorsOrigin(req.headers.origin) } : {}),
      });

      try {
        for await (const event of runChatTurn({ identity, threadId, text })) {
          writeEvent(reply, event);
          if (event.type === "done" || event.type === "error") break;
        }
      } catch (err) {
        writeEvent(reply, {
          type: "error",
          message: err instanceof Error ? err.message.slice(0, 500) : "turn_failed",
        });
      } finally {
        reply.raw.end();
      }
      return reply;
    },
  );
}

function configCorsOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  return origin;
}
