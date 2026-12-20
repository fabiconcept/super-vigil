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
} as const;
