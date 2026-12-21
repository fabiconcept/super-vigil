import type { RunResult, Sandbox } from "./sandbox.js";

/**
 * Git helpers for the code sandbox (T5.1). Every command goes through the
 * scrubbed sandbox env via execFile (args are never shell-interpreted).
 * Safety rules from FR-10/FR-12/FR-14 are enforced here, at the lowest
 * layer: protected branches are refused, and no code path can pass --force.
 */

/** Bot identity for sandbox commits — distinct from any human committer. */
const COMMIT_IDENTITY = [
  "-c",
  "user.name=AI Code Agent",
  "-c",
  "user.email=code-agent@localhost",
];

export class GitError extends Error {}

async function git(sb: Sandbox, args: string[], timeoutMs?: number): Promise<RunResult> {
  return sb.run("git", args, { timeoutMs });
}

/** Run git and throw GitError on non-zero exit; returns stdout. */
export async function gitOrThrow(sb: Sandbox, args: string[]): Promise<string> {
  const r = await git(sb, args);
  if (r.code !== 0) {
    throw new GitError(
      `git ${args[0] ?? ""} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`,
    );
  }
  return r.stdout;
}

/**
 * Refuse anything that is not a safe feature-branch name: protected
 * branches (main/master/HEAD), option injection (leading "-"), spaces,
 * path tricks ("..", ".lock" suffix), anything outside [A-Za-z0-9._/-].
 */
export function assertSafeBranch(branch: string): void {
  const fail = (why: string): never => {
    throw new GitError(`unsafe branch "${branch}": ${why}`);
  };
  if (!branch) fail("empty");
  if (branch === "main" || branch === "master" || branch === "HEAD") {
    fail("protected branch — code never lands without a PR");
  }
  if (branch.startsWith("-")) fail("leading dash (option injection)");
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) fail("allowed characters are A-Za-z0-9._/-");
  if (branch.includes("..")) fail("consecutive dots");
  if (branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock")) {
    fail("invalid ref ending");
  }
}

/** Create and switch to a new feature branch (from the current HEAD). */
export async function createBranch(sb: Sandbox, branch: string): Promise<void> {
  assertSafeBranch(branch);
  await gitOrThrow(sb, ["checkout", "-b", branch]);
}

/** Current branch name (e.g. "code/run-123"). */
export async function currentBranch(sb: Sandbox): Promise<string> {
  return (await gitOrThrow(sb, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

/** `git status --porcelain` lines (empty → clean tree). */
export async function statusPorcelain(sb: Sandbox): Promise<string[]> {
  const out = await gitOrThrow(sb, ["status", "--porcelain"]);
  return out.split("\n").map((l) => l.trimEnd()).filter(Boolean);
}

export interface DiffStat {
  /** Number of files with changes vs HEAD (staged + unstaged). */
  files: number;
  added: number;
  deleted: number;
  paths: string[];
}

/**
 * Parse `git diff --numstat <range>` into aggregate line/file counts.
 * Defaults to the working tree vs HEAD; pass explicit revisions for
 * committed ranges (e.g. `diffStat(sb, "HEAD^", "HEAD")` after a revert).
 */
export async function diffStat(sb: Sandbox, ...range: string[]): Promise<DiffStat> {
  const out = await gitOrThrow(sb, ["diff", "--numstat", ...(range.length > 0 ? range : ["HEAD"])]);
  const paths: string[] = [];
  let added = 0;
  let deleted = 0;
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [a, d, ...rest] = line.split("\t");
    paths.push(rest.join("\t"));
    added += Number(a) || 0;
    deleted += Number(d) || 0;
  }
  return { files: paths.length, added, deleted, paths };
}

/** Stage everything and commit with the bot identity; returns the new sha. */
export async function commitAll(sb: Sandbox, message: string): Promise<string> {
  const changes = await statusPorcelain(sb);
  if (changes.length === 0) throw new GitError("nothing to commit");
  await gitOrThrow(sb, ["add", "-A"]);
  await gitOrThrow(sb, [...COMMIT_IDENTITY, "commit", "-m", message]);
  return (await gitOrThrow(sb, ["rev-parse", "HEAD"])).trim();
}

/**
 * Push a feature branch to origin. Never force (no caller can add the flag —
 * the args are fixed here), never a protected branch (FR-12/FR-14).
 */
export async function pushBranch(sb: Sandbox, branch: string): Promise<void> {
  assertSafeBranch(branch);
  await gitOrThrow(sb, ["push", "origin", branch]);
}

/** Short subject of the tip commit (for summaries). */
export async function tipSubject(sb: Sandbox): Promise<string> {
  return (await gitOrThrow(sb, ["log", "-1", "--pretty=%s"])).trim();
}
