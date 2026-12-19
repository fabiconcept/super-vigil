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
