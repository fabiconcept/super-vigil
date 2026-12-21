import { createSign, createPrivateKey } from "node:crypto";
import { config } from "../config.js";

/**
 * Minimal GitHub REST client (T5.2). No octokit — a handful of endpoints
 * with global fetch. Auth: GitHub App installation token when the App env
 * vars are set (FR-10: bot identity), else the dev PAT. When neither is
 * configured, callers treat the run as local-only (no PR).
 */

const API = "https://api.github.com";

export function isConfigured(): boolean {
  const app = Boolean(config.githubAppId && config.githubAppPrivateKey && config.githubAppInstallationId);
  return app || Boolean(config.githubToken);
}

/** Extract owner/repo from the common GitHub URL shapes. */
export function parseGitHubRepo(url: string): { owner: string; repo: string } | null {
  const m = url.match(
    /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/.]+?)(?:\.git)?$/,
  );
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

/** App auth: short-lived JWT signed with the App private key (RS256). */
function appJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object): string =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const payload = b64({ iat: now - 60, exp: now + 540, iss: config.githubAppId });
  const key = createPrivateKey(config.githubAppPrivateKey);
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(key, "base64url")}`;
}

let cachedToken: { token: string; at: number } | null = null;

/** Installation token (cached ~45 min) or the dev PAT. */
async function authToken(): Promise<string> {
  if (config.githubAppId && config.githubAppPrivateKey && config.githubAppInstallationId) {
    if (cachedToken && Date.now() - cachedToken.at < 45 * 60_000) return cachedToken.token;
    const res = await fetch(
      `${API}/app/installations/${config.githubAppInstallationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${appJwt()}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!res.ok) throw new Error(`github: installation token failed (${res.status})`);
    const body = (await res.json()) as { token: string };
    cachedToken = { token: body.token, at: Date.now() };
    return body.token;
  }
  if (config.githubToken) return config.githubToken;
  throw new Error("github: no credentials configured");
}

async function gh<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await authToken()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`github: ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export interface PullRequestRef {
  number: number;
  url: string;
}

/** Open a PR (FR-11: caller supplies the plain-language body). */
export async function createPullRequest(input: {
  owner: string;
  repo: string;
  title: string;
  body: string;
  head: string;
  base: string;
}): Promise<PullRequestRef> {
  const pr = await gh<{ number: number; html_url: string }>(
    "POST",
    `/repos/${input.owner}/${input.repo}/pulls`,
    { title: input.title, body: input.body, head: input.head, base: input.base },
  );
  return { number: pr.number, url: pr.html_url };
}

/** Combined CI state for a commit sha: pending | success | failure | error. */
export async function commitStatus(
  owner: string,
  repo: string,
  sha: string,
): Promise<"pending" | "success" | "failure" | "error"> {
  const body = await gh<{ state: string }>(
    "GET",
    `/repos/${owner}/${repo}/commits/${sha}/status`,
  );
  if (body.state === "success") return "success";
  if (body.state === "failure") return "failure";
  if (body.state === "error") return "error";
  return "pending";
}

/** Squash-merge a PR (T5.3 auto-merge / owner approval path). */
export async function mergePullRequest(input: {
  owner: string;
  repo: string;
  number: number;
  commitTitle: string;
}): Promise<{ merged: boolean; message: string }> {
  const res = await gh<{ merged: boolean; message: string }>(
    "PUT",
    `/repos/${input.owner}/${input.repo}/pulls/${input.number}/merge`,
    { commit_title: input.commitTitle, merge_method: "squash" },
  );
  return { merged: res.merged, message: res.message };
}

/** Open a revert PR for an already-merged PR (T5.4). */
export async function revertPullRequest(
  owner: string,
  repo: string,
  number: number,
): Promise<{ number: number; url: string }> {
  const pr = await gh<{ number: number; html_url: string }>(
    "POST",
    `/repos/${owner}/${repo}/pulls/${number}/revert`,
  );
  return { number: pr.number, url: pr.html_url };
}
