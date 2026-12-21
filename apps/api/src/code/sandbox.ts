import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";

/**
 * Code sandbox (T5.1): every run gets a fresh git clone in a temp dir with a
 * scrubbed environment — the child never inherits the parent's env, so
 * DATABASE_URL, SESSION_SECRET, platform/GitHub tokens and friends cannot
 * reach code the agent (or a dependency) executes. Only PATH (to find
 * binaries) and explicitly allowed vars (e.g. the model key for OpenCode)
 * pass through. A Docker-backed mode can replace the execution layer later
 * without changing callers.
 */

export interface RunResult {
  /** Process exit code; 124 when the command was killed by the timeout. */
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra vars layered onto the scrubbed env (caller-controlled only). */
  allowEnv?: Record<string, string>;
}

export interface Sandbox {
  /** Root of the fresh clone (inside the temp dir). */
  readonly dir: string;
  run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>;
}

export interface SandboxOptions {
  /** Local path or URL of the repo to clone. */
  repoUrl: string;
  /** Branch or tag to check out. Defaults to config.codeRepoRef. */
  ref?: string;
  /** Vars allowed into every command in this sandbox (model keys, …). */
  allowEnv?: Record<string, string>;
  /** Default per-command timeout. Defaults to config.sandboxTimeoutMin. */
  timeoutMs?: number;
}

/** Cap combined stdout+stderr so a runaway process cannot eat memory. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const CLONE_TIMEOUT_MS = 120_000;

/**
 * Build the child environment from scratch. The parent's env is never spread
 * in — unknown vars are dropped by construction.
 */
export function buildSandboxEnv(
  home: string,
  allow: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: path.join(home, "tmp"),
    LANG: process.env.LANG ?? "C.UTF-8",
    // Never prompt for credentials; ignore system git config.
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    // Keep every tool's dotfiles inside the sandbox, not the real home.
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
  };
  for (const [key, value] of Object.entries(allow)) env[key] = value;
  return env;
}

interface RawOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
}

/** execFile with a hard timeout — never a shell, so args stay args. */
function runRaw(cmd: string, args: string[], opts: RawOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    execFile(
      cmd,
      args,
      {
        env: opts.env,
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - started;
        if (err && typeof err.code === "string") {
          // Spawn-level failure (ENOENT, EACCES, …) — the command never ran.
          reject(new Error(`sandbox: cannot run ${cmd}: ${err.code}`));
          return;
        }
        const timedOut = Boolean(err && err.killed);
        const code =
          err == null ? 0 : typeof err.code === "number" ? err.code : timedOut ? 124 : -1;
        resolve({
          code,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut,
          durationMs,
        });
      },
    );
  });
}

/**
 * Clone `repoUrl` into a temp dir, hand `fn` a scrubbed sandbox, and always
 * remove the temp dir afterwards (success or failure).
 */
export async function withSandbox<T>(
  opts: SandboxOptions,
  fn: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  if (!opts.repoUrl) throw new Error("sandbox: CODE_REPO_URL is not configured");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sp-code-"));
  const dir = path.join(root, "repo");
  const baseAllow = opts.allowEnv ?? {};
  const defaultTimeout =
    opts.timeoutMs ?? Math.max(1, config.sandboxTimeoutMin) * 60_000;

  const sandbox: Sandbox = {
    dir,
    run: (cmd, args, runOpts = {}) =>
      runRaw(cmd, args, {
        env: buildSandboxEnv(root, { ...baseAllow, ...(runOpts.allowEnv ?? {}) }),
        cwd: runOpts.cwd ?? dir,
        timeoutMs: runOpts.timeoutMs ?? defaultTimeout,
      }),
  };

  try {
    const ref = opts.ref ?? config.codeRepoRef;
    const cloneArgs = ["clone"];
    if (ref) cloneArgs.push("--depth", "1", "--branch", ref);
    cloneArgs.push(opts.repoUrl, dir);
    const clone = await runRaw("git", cloneArgs, {
      env: buildSandboxEnv(root, baseAllow),
      cwd: root,
      timeoutMs: CLONE_TIMEOUT_MS,
    });
    if (clone.code !== 0) {
      throw new Error(
        `sandbox: git clone failed (exit ${clone.code}): ${(clone.stderr || clone.stdout).trim().slice(0, 500)}`,
      );
    }
    return await fn(sandbox);
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
