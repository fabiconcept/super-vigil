import { buildApp } from "./app.js";
import { config } from "./config.js";
import { closePool } from "./db.js";
import { mcpRuntime } from "./mcp/runtime.js";

async function main() {
  if (!config.databaseUrl) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  console.log(`AI service listening on ${config.host}:${config.port} (${config.env})`);

  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received, shutting down…`);
    try {
      await app.close();
      await mcpRuntime.closeAll();
      await closePool();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
