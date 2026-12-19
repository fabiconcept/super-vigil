import type { ApprovalSettings, Identity, PlatformRole, Tier } from "./types.js";

export const DEFAULT_APPROVALS: ApprovalSettings = {
  level_direction: "1-is-highest",
  tier2_approvers: ["admin"],
  tier3_approvers: ["owner", "highest-level-admin"],
};

/** Value that means "most access" under the configured direction. */
export function highestLevel(settings: ApprovalSettings): number {
  return settings.level_direction === "1-is-highest" ? 1 : 5;
}

/**
 * May this person *ask* for an action at this tier?
 * Permissions follow the person (PRD §8): the AI can do for a person only
 * what they can already do in the platform — role checks on individual tools
 * handle that; here we gate the tier itself. Tier 5 is never requestable.
 */
export function canRequestTier(identity: Identity, tier: Tier): boolean {
  if (tier >= 5) return false;
  return true;
}

/** Does this identity satisfy a tool's required platform role? */
export function hasRequiredRole(
  identity: Identity,
  required: PlatformRole,
): boolean {
  if (required === "operator") return true;
  return identity.platformRole === "admin";
}

/**
 * May this person decide an approval at this tier?
 * - Tier 2: any admin (level covers the item).
 * - Tier 3: the owner, or an admin at the highest level.
 * - Tier 4+: owner only (code merges, Phase 5).
 * Self-approval is not allowed for tier 3+.
 */
export function canApprove(
  identity: Identity,
  tier: Tier,
  settings: ApprovalSettings = DEFAULT_APPROVALS,
  requesterId?: string,
): boolean {
  if (tier >= 5) return false;
  if (tier === 4) return identity.isOwner;
  if (tier === 3) {
    if (requesterId && identity.userId === requesterId) return false;
    if (identity.isOwner) return true;
    if (identity.platformRole !== "admin") return false;
    return identity.level !== null && identity.level === highestLevel(settings);
  }
  // tier 2
  if (settings.tier2_approvers.includes("owner") && identity.isOwner) return true;
  return identity.platformRole === "admin";
}
