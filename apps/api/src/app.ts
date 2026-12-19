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
    if (status >= 500) req.log.error(err);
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
