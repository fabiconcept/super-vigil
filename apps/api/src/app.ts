import Fastify from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { attachIdentity } from "./auth.js";
import { authRoutes } from "./routes/auth.js";
import { threadRoutes } from "./routes/threads.js";
import { chatRoutes } from "./routes/chat.js";
import { memoryRoutes } from "./routes/memory.js";
import { approvalRoutes } from "./routes/approvals.js";
import { mcpRoutes } from "./routes/mcp.js";
import { auditRoutes, notificationRoutes, spendRoutes } from "./routes/audit.js";
import { killSwitchRoutes, opsRoutes, settingsRoutes } from "./routes/settings.js";
import { reminderRoutes } from "./routes/reminders.js";
import { workerRoutes } from "./routes/workers.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { onboardingRoutes } from "./routes/onboarding.js";
import { codeRoutes } from "./routes/code.js";
import { observabilityRoutes } from "./routes/observability.js";
import { sweepStaleCodeRuns } from "./code/agent.js";
import { ingestEvent } from "./observability/ingest.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Raw JSON payload, kept for webhook signature verification (T3.3). */
    rawBody?: string;
  }
}

const ALLOWED_ORIGINS = new Set(
  [
    config.publicUrl,
    config.platformUrl,
    "http://localhost:5173",
    "http://127.0.0.1:5173",
  ].filter(Boolean),
);

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(cookie, { secret: config.sessionSecret });

  // Keep the raw JSON string alongside the parsed body (webhook signatures
  // are computed over the exact bytes).
  app.addContentTypeParser<string>(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      (_req as { rawBody?: string }).rawBody = body;
      if (body === "") return done(null, undefined);
      try {
        done(null, JSON.parse(body));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  await app.register(cors, {
    origin(origin, cb) {
      // Same-origin (no Origin header) and allow-listed callers (console
      // dev server, the platform's chat widget).
      if (!origin || ALLOWED_ORIGINS.has(origin)) return cb(null, true);
      cb(null, false);
    },
    credentials: true,
  });

  app.decorateRequest("identity", null);
  app.addHook("onRequest", async (req) => {
    await attachIdentity(req);
  });

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number };
    const status = e.statusCode ?? 500;
    if (status >= 500) {
      req.log.error(err);
      // FR-16: 5xx errors feed ingestion → grouping → alerts. Fire-and-forget;
      // observability must never break the response.
      void ingestEvent({
        level: "error",
        source: "api",
        name: e.name,
        message: `${status} ${req.method} ${req.url}: ${e.message || "internal_error"}`,
        stack: e.stack,
        route: `${req.method} ${req.url}`,
        request_id: typeof req.id === "string" ? req.id : undefined,
        context: { status },
      });
    }
    reply.code(status).send({ error: e.message || "internal_error" });
  });

  await app.register(authRoutes);
  await app.register(threadRoutes);
  await app.register(chatRoutes);
  await app.register(memoryRoutes);
  await app.register(approvalRoutes);
  await app.register(mcpRoutes);
  await app.register(auditRoutes);
  await app.register(spendRoutes);
  await app.register(notificationRoutes);
  await app.register(settingsRoutes);
  await app.register(killSwitchRoutes);
  await app.register(opsRoutes);
  await app.register(reminderRoutes);
  await app.register(workerRoutes);
  await app.register(webhookRoutes);
  await app.register(onboardingRoutes);
  await app.register(codeRoutes);
  await app.register(observabilityRoutes);

  // Code runs interrupted by a restart are failed on boot (T5.2).
  app.addHook("onReady", async () => {
    try {
      const n = await sweepStaleCodeRuns();
      if (n > 0) app.log.warn(`code: failed ${n} stale run(s) from a previous boot`);
    } catch (err) {
      app.log.error({ err }, "code: stale-run sweep failed");
    }
  });

  // Serve the built ops console (production). In development the Vite
  // dev server runs separately on :5173.
  const dist = config.consoleDist;
  if (fs.existsSync(path.join(dist, "index.html"))) {
    await app.register(fastifyStatic, { root: dist, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      reply.sendFile("index.html");
    });
  } else {
    app.setNotFoundHandler((req, reply) => {
      reply.code(404).send({ error: "not_found" });
    });
  }

  return app;
}
