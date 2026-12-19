import { seedSystemJobs, startWorker } from "@ai/api/jobs";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const seeded = await seedSystemJobs();
  if (seeded > 0) console.log(`[worker] seeded ${seeded} system job(s)`);

  const { stop } = startWorker();
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received, shutting down…`);
    await stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
