import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../config.js";
import { query } from "../db.js";
import { buildSandboxEnv } from "./sandbox.js";
import type { CodeRunRow } from "./agent.js";

/**
 * Release notes (T5.4, FR-14): plain-language "what shipped since the last
 * tag", built from merged code runs (tasks, reverts and dependency PRs).
 * Tags are read from the configured origin — locally without network.
 */

const execFileAsync = promisify(execFile);
const DEFAULT_WINDOW_DAYS = 30;

function isLocalPath(repoUrl: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(repoUrl) && !repoUrl.includes("@");
}

async function gitLocal(origin: string, args: string[]): Promise<string> {
  const r = await execFileAsync("git", ["--git-dir", origin, ...args], {
    env: buildSandboxEnv("/tmp"),
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  return r.stdout ?? "";
}

function semverKey(tag: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function betterTag(a: string, b: string): string {
  const ka = semverKey(a);
  const kb = semverKey(b);
  if (ka && kb) {
    for (let i = 0; i < 3; i++) {
      if (ka[i]! !== kb[i]!) return ka[i]! > kb[i]! ? a : b;
    }
    return a;
  }
  if (ka && !kb) return a;
  if (!ka && kb) return b;
  return a > b ? a : b;
}

/** Latest tag on the origin, plus its date when readable locally. */
export async function latestTag(
  repoUrl: string,
): Promise<{ tag: string | null; date: string | null }> {
  try {
    if (isLocalPath(repoUrl)) {
      const list = await gitLocal(repoUrl, ["tag", "--sort=-v:refname"]);
      const tags = list.split("\n").map((t) => t.trim()).filter(Boolean);
      const tag = tags.length > 0 ? tags[0]! : null;
      if (!tag) return { tag: null, date: null };
      const date = (
        await gitLocal(repoUrl, ["log", "-1", "--format=%cI", tag])
      ).trim();
      return { tag, date: date || null };
    }
    const r = await execFileAsync("git", ["ls-remote", "--tags", repoUrl], {
      env: buildSandboxEnv("/tmp"),
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    const tags = (r.stdout ?? "")
      .split("\n")
      .map((line) => line.split("\t")[1] ?? "")
      .filter((ref) => ref.startsWith("refs/tags/") && !ref.endsWith("^{}"))
      .map((ref) => ref.slice("refs/tags/".length));
    const tag = tags.reduce<string | null>((best, t) => (best ? betterTag(best, t) : t), null);
    return { tag, date: null };
  } catch {
    return { tag: null, date: null };
  }
}

export interface ReleaseNotesResult {
  notes: string;
  since_tag: string | null;
  since: string;
  count: number;
}

/**
 * Merge summary since the last tag (or `since` ISO, or the default window),
 * in plain language: what changed, why, risk, PR and who asked.
 */
export async function releaseNotes(opts: { since?: string } = {}): Promise<
  ReleaseNotesResult | { error: string }
> {
  const repoUrl = config.codeRepoUrl;
  if (!repoUrl) return { error: "no_repo_configured" };

  const { tag, date } = await latestTag(repoUrl);
  const since =
    opts.since ??
    date ??
    new Date(Date.now() - DEFAULT_WINDOW_DAYS * 86_400_000).toISOString();

  const { rows } = await query<
    CodeRunRow & { requester_name: string | null }
  >(
    `SELECT cr.*, u.name AS requester_name
       FROM code_runs cr
       LEFT JOIN users u ON u.id = cr.requester_id
      WHERE cr.status = 'merged' AND cr.finished_at >= $1::timestamptz
      ORDER BY cr.finished_at ASC
      LIMIT 200`,
    [since],
  );

  const header = [
    "# Release notes",
    tag ? `Since tag ${tag}` : `Since ${new Date(since).toUTCString().slice(0, 16)}`,
    `${rows.length} change${rows.length === 1 ? "" : "s"} merged`,
    "",
  ];
  const items = rows.map((r) => {
    const what = (r.summary_what ?? r.task).replace(/\s+/g, " ").trim();
    const why = r.summary_why ? ` — ${r.summary_why.replace(/\s+/g, " ").trim()}` : "";
    const bits = [
      r.risk ? `risk ${r.risk}` : null,
      r.pr_number ? `PR #${r.pr_number}` : r.branch ?? null,
      r.requester_name ? `by ${r.requester_name}` : null,
      r.kind !== "task" ? r.kind : null,
    ].filter(Boolean);
    return `- **${what}**${why} (${bits.join(", ")})`;
  });

  return {
    notes: [...header, ...items].join("\n"),
    since_tag: tag,
    since,
    count: rows.length,
  };
}
