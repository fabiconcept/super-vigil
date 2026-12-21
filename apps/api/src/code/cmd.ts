import type { RunResult, Sandbox } from "./sandbox.js";

/** Split a configured command into argv (whitespace only; no shell). */
export function argv(spec: string): string[] {
  return spec.split(/\s+/).filter(Boolean);
}

/** Run a configured command in the sandbox; empty spec → success no-op. */
export async function runSplit(sb: Sandbox, spec: string): Promise<RunResult> {
  const parts = argv(spec);
  if (parts.length === 0) {
    return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 };
  }
  return sb.run(parts[0]!, parts.slice(1));
}
