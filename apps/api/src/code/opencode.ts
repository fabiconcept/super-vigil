import path from "node:path";
import type { ModelEndpoint } from "@ai/shared";

/**
 * OpenCode engine glue (T5.2): the Code agent runs as `opencode run` inside
 * the sandbox. This module builds the sandbox's opencode config (providers
 * only — credentials arrive via env, never written to disk), the task prompt
 * (FR-11 ordering), and a best-effort parser for the JSON event stream
 * (token usage).
 */

export interface OpencodeLaunch {
  /** Extra env the sandbox must pass through (credential only). */
  allowEnv: Record<string, string>;
  /** Provider/model reference for --model ("" when no credential is available). */
  modelRef: string;
  /** opencode config object to persist in the sandbox home. */
  config: Record<string, unknown>;
}

const PROVIDER_ID = "sandbox";

/**
 * Map our model settings onto an opencode provider. The API key is handed
 * to the sandbox as env (SANDBOX_MODEL_API_KEY) and referenced by name in
 * the config — no secret is ever written to the config file or the repo.
 */
export function buildOpencodeLaunch(endpoint: ModelEndpoint): OpencodeLaunch {
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    share: "disabled",
    automations: false,
    providers: {},
  };
  const allowEnv: Record<string, string> = {};
  const models: Record<string, { name: string }> = {
    [endpoint.model]: { name: endpoint.model },
  };

  if (endpoint.provider === "anthropic") {
    const key = process.env.ANTHROPIC_API_KEY ?? "";
    (config.providers as Record<string, unknown>)[PROVIDER_ID] = {
      name: "Sandbox (Anthropic)",
      package: "@opencode/ai/providers/anthropic",
      env: ["SANDBOX_MODEL_API_KEY"],
      models,
    };
    if (key) {
      allowEnv.SANDBOX_MODEL_API_KEY = key;
      return { allowEnv, modelRef: `${PROVIDER_ID}/${endpoint.model}`, config };
    }
    return { allowEnv, modelRef: "", config };
  }

  const key = process.env.OPENAI_COMPAT_API_KEY ?? "";
  const baseURL = process.env.OPENAI_COMPAT_BASE_URL ?? "";
  (config.providers as Record<string, unknown>)[PROVIDER_ID] = {
    name: "Sandbox (OpenAI-compatible)",
    package: "@opencode/ai/providers/openai-compatible",
    env: ["SANDBOX_MODEL_API_KEY"],
    settings: { baseURL },
    models,
  };
  if (key && baseURL) {
    allowEnv.SANDBOX_MODEL_API_KEY = key;
    return { allowEnv, modelRef: `${PROVIDER_ID}/${endpoint.model}`, config };
  }
  return { allowEnv, modelRef: "", config };
}

/** Where opencode looks for global config (HOME + XDG variants, both sandboxed). */
export function opencodeConfigPaths(home: string): string[] {
  return [
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(home, "xdg-config", "opencode", "opencode.json"),
  ];
}

/**
 * The task prompt. Order is FR-11: understand → change → test → verify →
 * summary. Git is explicitly reserved for us (the platform) afterwards.
 */
export function buildTaskPrompt(task: string): string {
  return `You are the Code agent inside an isolated sandbox clone of the platform repository. Complete this task:

${task}

Rules (strict):
1. Work in this order: understand the relevant code first; make the change; ADD OR UPDATE A TEST that fails before your change and passes after; run the test suite to confirm it passes.
2. NEVER run any git command (no add, commit, push, checkout, stash, reset…). Never touch the .git directory. The platform handles branching, committing and the PR.
3. Only modify files inside this repository.
4. When the tests pass, write a file named PR_SUMMARY.md at the repository root with exactly these Markdown sections:

## What changed
## Why
## How to undo
## Risk

Write them in plain language for a non-developer. Under "Risk" write either "low" or "high" — write "high" if you touched login or permissions, database migrations, environment or deploy settings, CI files, major dependency versions, or anything security-sensitive; otherwise "low".
5. Stop as soon as PR_SUMMARY.md is written.`;
}

export interface ParsedSummary {
  what: string | null;
  why: string | null;
  undo: string | null;
  risk: string | null;
}

/** Parse PR_SUMMARY.md's four sections (missing sections come back null). */
export function parseSummary(markdown: string): ParsedSummary {
  const section = (heading: string): string | null => {
    const re = new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`, "i");
    const m = markdown.match(re);
    return m?.[1]?.trim() || null;
  };
  return {
    what: section("What changed"),
    why: section("Why"),
    undo: section("How to undo"),
    risk: section("Risk"),
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Best-effort token usage from `opencode run --format json`. Event schemas
 * vary across versions, so we take the maximum of any well-known field
 * names found anywhere in the stream (repeats of a cumulative total do not
 * double-count; per-message counts are approximated).
 */
export function parseUsage(stdout: string): TokenUsage {
  const pick = (patterns: RegExp[]): number => {
    let max = 0;
    for (const re of patterns) {
      for (const m of stdout.matchAll(re)) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > max) max = n;
      }
    }
    return max;
  };
  return {
    inputTokens: pick([
      /"input_tokens"\s*:\s*(\d+)/gi,
      /"inputTokens"\s*:\s*(\d+)/gi,
      /"prompt_tokens"\s*:\s*(\d+)/gi,
    ]),
    outputTokens: pick([
      /"output_tokens"\s*:\s*(\d+)/gi,
      /"outputTokens"\s*:\s*(\d+)/gi,
      /"completion_tokens"\s*:\s*(\d+)/gi,
    ]),
  };
}
