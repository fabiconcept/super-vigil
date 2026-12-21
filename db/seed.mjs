#!/usr/bin/env node
/**
 * Seeds the AI service database with the owner account and default settings.
 * Idempotent: safe to re-run.
 * Usage: DATABASE_URL=... node db/seed.mjs
 */
import pg from "pg";

const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const DEFAULT_SETTINGS = {
  // Role → model mapping. The system talks about roles, never model names
  // in prompts (PRD §6). Change these to swap providers — no code change.
  models: {
    strong: { provider: "anthropic", model: "claude-opus-5", fallback: { provider: "anthropic", model: "claude-sonnet-5" } },
    mid: { provider: "anthropic", model: "claude-sonnet-5", fallback: { provider: "openai-compatible", model: "grok-4" } },
    cheap: { provider: "anthropic", model: "claude-haiku-5", fallback: { provider: "openai-compatible", model: "deepseek-chat" } },
  },
  budget: {
    monthly_limit_usd: 100,
    split: { chat: 40, code: 30, background: 20, reserve: 10 },
    alert_percents: [50, 80],
  },
  approvals: {
    // PRD §8: who may approve what. level_direction resolves "highest level"
    // (the platform currently mixes 1-is-top and 5-is-top — PRD T0.5).
    level_direction: "1-is-highest",
    tier2_approvers: ["admin"],
    tier3_approvers: ["owner", "highest-level-admin"],
  },
  auto_merge: { enabled: true, freeze: { start: null, end: null } },
  identity: { platform_url: process.env.PLATFORM_URL ?? "https://uqc-admin.vercel.app" },
};

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  // Owner account (platform identity is filled in on first sign-in).
  const owner = process.env.OWNER_NAME ?? "Owner";
  const existing = await client.query("SELECT id FROM users WHERE is_owner LIMIT 1");
  if (existing.rows.length === 0) {
    await client.query(
      `INSERT INTO users (name, platform_role, is_owner, timezone)
       VALUES ($1, 'admin', TRUE, $2)`,
      [owner, process.env.OWNER_TZ ?? "UTC"],
    );
    console.log(`seeded owner user: ${owner}`);
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await client.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [key, JSON.stringify(value)],
    );
    console.log(`seeded settings: ${key}`);
  }

  // Ops + Overseer shared threads.
  for (const kind of ["ops", "overseer"]) {
    await client.query(
      `INSERT INTO threads (kind, title) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [kind, kind === "ops" ? "Ops" : "Overseer"],
    );
  }
  console.log("seeded shared threads.");
  console.log("Done.");
} finally {
  await client.end();
}
