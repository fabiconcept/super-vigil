import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const config = {
  env: process.env.NODE_ENV ?? "development",
  port: Number(process.env.API_PORT ?? 4000),
  host: process.env.API_HOST ?? "0.0.0.0",
  publicUrl: (process.env.PUBLIC_URL ?? "http://localhost:4000").replace(/\/$/, ""),
  sessionSecret: process.env.SESSION_SECRET ?? "dev-secret-change-me",
  databaseUrl: process.env.DATABASE_URL ?? "",
  platformUrl: (process.env.PLATFORM_URL ?? "https://uqc-admin.vercel.app").replace(/\/$/, ""),
  /**
   * Admin bearer token for the main platform (R5: own credential, secret
   * store only, never shown to a model). Lets approved invites create the
   * account in the platform's admin system. Unset → local-only invites.
   */
  platformAdminToken: process.env.PLATFORM_ADMIN_TOKEN ?? "",
  /** One-time sign-in links expire after 7 days. */
  inviteTtlHours: 168,
  devLogin: process.env.DEV_LOGIN === "1",
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  /** Optional: verifies Resend webhook signatures (svix scheme) when set. */
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "AI Assistant <assistant@localhost>",
  logLevel: process.env.LOG_LEVEL ?? "info",
  /** Built ops console (served in production; Vite dev server in development). */
  consoleDist: path.resolve(here, "../../console/dist"),
  sessionTtlDays: 30,
  /** Truncate tool output handed to the model (bulky output → short result + archive ref). */
  toolResultMaxChars: 8000,
  // --- Phase 5 (T5.1): code sandbox + GitHub identity ---
  /** Repo the Code agent checks out (local path or URL). Empty → code runs refuse to start. */
  codeRepoUrl: process.env.CODE_REPO_URL ?? "",
  /** Branch/tag the sandbox checks out (commit SHAs are not supported). */
  codeRepoRef: process.env.CODE_REPO_REF || "main",
  /** OpenCode binary used as the code-agent engine inside the sandbox (T5.2). */
  opencodeBin: process.env.OPENCODE_BIN ?? "opencode",
  /** Per-command sandbox timeout in minutes (clones get their own fixed cap). */
  sandboxTimeoutMin: Number(process.env.SANDBOX_TIMEOUT_MIN ?? 10),
  /** Install/test commands the sandbox runs before and after the agent (whitespace-split). */
  codeInstallCmd: process.env.CODE_INSTALL_CMD ?? "pnpm install --frozen-lockfile",
  codeTestCmd: process.env.CODE_TEST_CMD ?? "pnpm test",
  /** In-range dependency refresh for the weekly dep PR (T5.6; never --latest). */
  depsUpdateCmd: process.env.CODE_UPDATE_CMD ?? "pnpm update",
  /** GitHub App identity (FR-10: a bot that cannot push to main). */
  githubAppId: process.env.GITHUB_APP_ID ?? "",
  githubAppPrivateKey: (process.env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  githubAppInstallationId: process.env.GITHUB_APP_INSTALLATION_ID ?? "",
  /** Dev fallback PAT when no App is configured. Never used by tests. */
  githubToken: process.env.GITHUB_TOKEN ?? "",
  // --- Phase 6 (T6.1–T6.4): observability ---
  /**
   * Shared secret for POST /api/ingest/errors (services report their own
   * errors). Unset → only admin sessions may ingest (dev/tests).
   */
  ingestToken: process.env.INGEST_TOKEN ?? "",
  /** Optional control endpoint for the restart mitigation rung (FR-18). */
  restartWebhookUrl: process.env.RESTART_WEBHOOK_URL ?? "",
  /** Optional endpoint that performs deploy rollback (FR-19/FR-20). */
  deployRollbackUrl: process.env.DEPLOY_ROLLBACK_URL ?? "",
} as const;
