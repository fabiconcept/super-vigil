import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Identity, PlatformRole } from "@ai/shared";
import { config } from "./config.js";
import { query, queryOne } from "./db.js";
import { verifyPlatformToken } from "./platform.js";

declare module "fastify" {
  interface FastifyRequest {
    identity: Identity | null;
  }
}

const hashToken = (raw: string): string =>
  createHash("sha256").update(raw).digest("hex");

/** Issues an AI-console session (opaque token, stored hashed). */
export async function issueSession(userId: string): Promise<string> {
  const raw = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + config.sessionTtlDays * 86_400_000);
  await query(
    "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2,$3)",
    [userId, hashToken(raw), expires.toISOString()],
  );
  return raw;
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie("ai_session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.env === "production",
    path: "/",
    maxAge: config.sessionTtlDays * 86_400,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie("ai_session", { path: "/" });
}

interface SessionRow {
  user_id: string;
  name: string;
  platform_role: PlatformRole;
  is_owner: boolean;
  level: number | null;
}

async function identityFromSessionToken(raw: string): Promise<Identity | null> {
  const row = await queryOne<SessionRow>(
    `SELECT s.user_id, u.name, u.platform_role, u.is_owner, u.level
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [hashToken(raw)],
  );
  if (!row) return null;
  return {
    userId: row.user_id,
    name: row.name,
    platformRole: row.platform_role,
    isOwner: row.is_owner,
    level: row.level,
  };
}

/** Upsert the local mirror of a platform identity on first sign-in. */
async function upsertPlatformUser(platformUser: {
  id: string;
  name: string;
  role: string;
}): Promise<Identity> {
  const platformRole: PlatformRole =
    platformUser.role === "admin" ? "admin" : "operator";
  const row = await queryOne<SessionRow>(
    `INSERT INTO users (platform_user_id, name, platform_role, last_seen_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (platform_user_id) DO UPDATE
       SET name = EXCLUDED.name, platform_role = EXCLUDED.platform_role, last_seen_at = now()
     RETURNING id AS user_id, name, platform_role, is_owner, level`,
    [platformUser.id, platformUser.name, platformRole],
  );
  if (!row) throw new Error("failed to upsert platform user");
  return {
    userId: row.user_id,
    name: row.name,
    platformRole: row.platform_role,
    isOwner: row.is_owner,
    level: row.level,
  };
}

// Short cache so a chat burst does not hammer the platform's session endpoint.
const bearerCache = new Map<string, { identity: Identity; at: number }>();
const BEARER_TTL_MS = 60_000;

async function identityFromBearer(token: string): Promise<Identity | null> {
  const key = hashToken(token);
  const hit = bearerCache.get(key);
  if (hit && Date.now() - hit.at < BEARER_TTL_MS) return hit.identity;

  const platformUser = await verifyPlatformToken(token);
  if (!platformUser) {
    bearerCache.delete(key);
    return null;
  }
  const identity = await upsertPlatformUser(platformUser);
  bearerCache.set(key, { identity, at: Date.now() });
  return identity;
}

/** Resolves cookie session or platform bearer token → identity. */
export async function resolveIdentity(request: FastifyRequest): Promise<Identity | null> {
  const cookie = request.cookies?.ai_session;
  if (cookie) {
    const identity = await identityFromSessionToken(cookie);
    if (identity) return identity;
  }
  const auth = request.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    return identityFromBearer(auth.slice(7).trim());
  }
  return null;
}

export async function attachIdentity(request: FastifyRequest): Promise<void> {
  request.identity = await resolveIdentity(request);
}

export function requireIdentity(request: FastifyRequest): Identity {
  if (!request.identity) {
    const err = new Error("unauthorized") as Error & { statusCode: number };
    err.statusCode = 401;
    throw err;
  }
  return request.identity;
}

export async function revokeSession(rawToken: string): Promise<void> {
  await query(
    "UPDATE sessions SET revoked_at = now() WHERE token_hash = $1",
    [hashToken(rawToken)],
  );
}
