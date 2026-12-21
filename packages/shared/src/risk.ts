import type { RiskKind, RiskLabel, Tier } from "./types.js";

/** Risk kind → autonomy tier (PRD §8). */
export function tierForRiskKind(kind: RiskKind): Tier {
  switch (kind) {
    case "read":
      return 0;
    case "write":
      return 2;
    case "destructive":
      return 3;
  }
}

export function riskLabelForTier(tier: Tier): RiskLabel {
  if (tier <= 1) return "Low";
  if (tier === 2) return "Medium";
  if (tier === 3) return "High";
  return "Critical";
}

/** Tiers 2+ pause for approval; tier 5 is never executable. */
export function requiresApproval(tier: Tier): boolean {
  return tier >= 2 && tier <= 4;
}

export function isNeverAllowed(tier: Tier): boolean {
  return tier === 5;
}

/** PRD §8 auto-merge conditions — all must hold. */
export interface AutoMergeInput {
  ci_passed: boolean;
  staging_health_passed: boolean;
  changed_lines: number;
  changed_files: number;
  includes_test: boolean;
  touched_paths: string[];
  in_freeze_window: boolean;
}

export interface AutoMergeVerdict {
  ok: boolean;
  reasons: string[];
}

/**
 * Protected areas (PRD §8): login/permissions, migrations, env/deploy
 * settings, CI files, the AI's own policy files, major dependency upgrades.
 */
export const PROTECTED_PATH_PATTERNS: RegExp[] = [
  /(^|\/)(auth|login|permission|rbac|acl)[^/]*\.(ts|tsx|js|mjs)$/i,
  /(^|\/)migrations\//i,
  /\.(env|env\.(local|production))(\..*)?$/i,
  /(^|\/)(railway|docker|deploy|vercel|procfile)/i,
  /(^|\/)\.github\/workflows\//i,
  /(^|\/)(dockerfile|docker-compose)/i,
  /(^|\/)(policy|policies|kill[-_]?switch|approval[-_]?rules)/i,
  /(^|\/)package(-lock)?\.json$/i,
];

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATH_PATTERNS.some((re) => re.test(path));
}

/** PRD §8: the change must include a test to auto-merge. */
const TEST_PATH_PATTERNS: RegExp[] = [
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)tests?\//i,
  /(^|\/)__tests__\//i,
  /_test\.[a-z]+$/i,
];

export function hasTestFile(paths: string[]): boolean {
  return paths.some((p) => TEST_PATH_PATTERNS.some((re) => re.test(p)));
}

/**
 * True while now falls inside the freeze window. An incomplete window
 * (missing start or end, or start after end) never freezes anything.
 */
export function isInFreezeWindow(
  freeze: { start: string | null; end: string | null } | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!freeze?.start || !freeze.end) return false;
  const start = Date.parse(freeze.start);
  const end = Date.parse(freeze.end);
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) return false;
  const t = now.getTime();
  return t >= start && t <= end;
}

export function evaluateAutoMerge(input: AutoMergeInput): AutoMergeVerdict {
  const reasons: string[] = [];
  if (!input.ci_passed) reasons.push("CI has not passed");
  if (!input.staging_health_passed) reasons.push("Staging preview health check failed");
  if (input.changed_lines > 150) reasons.push(`Change is ${input.changed_lines} lines (limit 150)`);
  if (input.changed_files > 5) reasons.push(`Change touches ${input.changed_files} files (limit 5)`);
  if (!input.includes_test) reasons.push("Change includes no test");
  const protectedTouched = input.touched_paths.filter(isProtectedPath);
  if (protectedTouched.length > 0) {
    reasons.push(`Touches protected area: ${protectedTouched.slice(0, 3).join(", ")}`);
  }
  if (input.in_freeze_window) reasons.push("Inside a freeze window");
  return { ok: reasons.length === 0, reasons };
}
