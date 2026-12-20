import { config } from "./config.js";

export interface PlatformUser {
  id: string;
  name: string;
  role: string;
}

/**
 * Talks to the main platform's bearer-token session endpoint.
 * The AI never stores platform credentials — only verified identities.
 */
export async function verifyPlatformToken(token: string): Promise<PlatformUser | null> {
  try {
    const res = await fetch(`${config.platformUrl}/api/auth/session`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { user?: PlatformUser };
    if (!body.user?.id) return null;
    return body.user;
  } catch {
    return null;
  }
}

export interface PlatformMember {
  user: { id: string; name: string; role: string };
  /** Raw bearer token, returned once by the platform — email it, never store it. */
  token: string;
}

/**
 * Creates a teammate in the main platform's admin system (FR-28), using the
 * server-side admin credential — the token never reaches the model. Returns
 * null when the platform is unreachable or not configured.
 */
export async function createPlatformMember(input: {
  name: string;
  role: "admin" | "operator";
}): Promise<PlatformMember | null> {
  if (!config.platformAdminToken) return null;
  try {
    const login = await fetch(`${config.platformUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: config.platformAdminToken }),
      signal: AbortSignal.timeout(8000),
    });
    if (!login.ok) return null;
    const cookie = (login.headers.getSetCookie?.() ?? [login.headers.get("set-cookie")])
      .filter((c): c is string => Boolean(c))
      .map((c) => c.split(";")[0])
      .join("; ");
    if (!cookie.includes("uqc_session=")) return null;

    const res = await fetch(`${config.platformUrl}/api/admin/team`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: input.name, role: input.role }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as PlatformMember;
    if (!body.user?.id || !body.token) return null;
    return body;
  } catch {
    return null;
  }
}
