import { describe, expect, it } from "vitest";
import {
  canApprove,
  canRequestTier,
  hasRequiredRole,
  highestLevel,
} from "./permissions.js";
import { evaluateAutoMerge, requiresApproval, tierForRiskKind } from "./risk.js";

const admin = { userId: "u1", name: "Ada", platformRole: "admin" as const, isOwner: true, level: 1 };
const topAdmin = { userId: "u3", name: "Lee", platformRole: "admin" as const, isOwner: false, level: 1 };
const operator = { userId: "u2", name: "Sam", platformRole: "operator" as const, isOwner: false, level: 3 };

const settings = {
  level_direction: "1-is-highest" as const,
  tier2_approvers: ["admin"],
  tier3_approvers: ["owner", "highest-level-admin"],
};

describe("risk", () => {
  it("maps risk kinds to tiers", () => {
    expect(tierForRiskKind("read")).toBe(0);
    expect(tierForRiskKind("write")).toBe(2);
    expect(tierForRiskKind("destructive")).toBe(3);
  });

  it("requires approval for tiers 2-4 only", () => {
    expect(requiresApproval(0)).toBe(false);
    expect(requiresApproval(2)).toBe(true);
    expect(requiresApproval(4)).toBe(true);
    expect(requiresApproval(5)).toBe(false);
  });

  it("auto-merge only when everything passes", () => {
    const base = {
      ci_passed: true,
      staging_health_passed: true,
      changed_lines: 40,
      changed_files: 2,
      includes_test: true,
      touched_paths: ["src/foo.ts"],
      in_freeze_window: false,
    };
    expect(evaluateAutoMerge(base).ok).toBe(true);
    expect(evaluateAutoMerge({ ...base, ci_passed: false }).ok).toBe(false);
    expect(evaluateAutoMerge({ ...base, changed_lines: 200 }).ok).toBe(false);
    expect(evaluateAutoMerge({ ...base, includes_test: false }).ok).toBe(false);
    expect(evaluateAutoMerge({ ...base, touched_paths: ["migrations/001.sql"] }).ok).toBe(false);
    expect(evaluateAutoMerge({ ...base, in_freeze_window: true }).ok).toBe(false);
  });
});

describe("permissions", () => {
  it("checks required roles", () => {
    expect(hasRequiredRole(admin, "admin")).toBe(true);
    expect(hasRequiredRole(operator, "admin")).toBe(false);
    expect(hasRequiredRole(operator, "operator")).toBe(true);
  });

  it("highest level follows direction setting", () => {
    expect(highestLevel(settings)).toBe(1);
    expect(highestLevel({ ...settings, level_direction: "5-is-highest" })).toBe(5);
  });

  it("tier 2 needs admin role", () => {
    expect(canApprove(admin, 2, settings, "someone")).toBe(true);
    expect(canApprove(operator, 2, settings, "someone")).toBe(false);
  });

  it("tier 3: owner or top-level admin, never self", () => {
    expect(canApprove(admin, 3, settings, "someone")).toBe(true); // owner
    expect(canApprove(topAdmin, 3, settings, "someone")).toBe(true); // level 1 = highest
    expect(canApprove(operator, 3, settings, "someone")).toBe(false);
    expect(canApprove(topAdmin, 3, settings, topAdmin.userId)).toBe(false); // self
  });

  it("tier 4 owner-only, tier 5 never", () => {
    expect(canApprove(admin, 4, settings, "someone")).toBe(true);
    expect(canApprove(topAdmin, 4, settings, "someone")).toBe(false);
    expect(canApprove(admin, 5, settings, "someone")).toBe(false);
  });

  it("tier 5 is never requestable; 4 is (Phase 5 blocks it later)", () => {
    expect(canRequestTier(operator, 4)).toBe(true);
    expect(canRequestTier(operator, 5)).toBe(false);
  });
});
