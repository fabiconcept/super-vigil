/** Autonomy tiers (PRD §8). Tier 5 is never allowed. */
export type Tier = 0 | 1 | 2 | 3 | 4 | 5;

export type RiskKind = "read" | "write" | "destructive";

export type ModelRole = "strong" | "mid" | "cheap";

export type UsageCategory = "chat" | "code" | "background" | "incident";

export type PlatformRole = "admin" | "operator";

export type RiskLabel = "Low" | "Medium" | "High" | "Critical";

export interface Identity {
  userId: string;
  name: string;
  platformRole: PlatformRole;
  isOwner: boolean;
  /** Platform experience level, null until synced. */
  level: number | null;
}

export interface ApprovalSettings {
  /** The platform mixes conventions (PRD T0.5); this resolves "highest". */
  level_direction: "1-is-highest" | "5-is-highest";
  tier2_approvers: string[];
  tier3_approvers: string[];
}

export interface ModelEndpoint {
  provider: "anthropic" | "openai-compatible";
  model: string;
  fallback?: { provider: "anthropic" | "openai-compatible"; model: string };
}

export interface ModelSettings {
  strong: ModelEndpoint;
  mid: ModelEndpoint;
  cheap: ModelEndpoint;
}

export interface BudgetSettings {
  monthly_limit_usd: number;
  /** Suggested split (PRD §6): chat, code, background, reserve. */
  split: Partial<Record<UsageCategory | "reserve", number>>;
  alert_percents: number[];
}

/** Freeze window: auto-merge is refused while now() is inside [start, end]. */
export interface FreezeWindow {
  start: string | null;
  end: string | null;
}

export interface AutoMergeSettings {
  enabled: boolean;
  freeze: FreezeWindow;
}

export interface SettingsDocs {
  models: ModelSettings;
  budget: BudgetSettings;
  approvals: ApprovalSettings;
  auto_merge: AutoMergeSettings;
  identity: { platform_url: string };
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "executed"
  | "failed";

export interface ApprovalDto {
  id: string;
  created_at: string;
  decided_at: string | null;
  requester_id: string;
  requester_name?: string;
  thread_id: string | null;
  tier: Tier;
  action_type: string;
  preview_title: string;
  preview_body: string;
  risk_label: RiskLabel;
  status: ApprovalStatus;
  approver_id: string | null;
  approver_name?: string;
  decision_note: string | null;
  token_expires_at: string | null;
  result: unknown;
  error: string | null;
  /** True when the viewer may decide this approval. */
  can_decide?: boolean;
}

export interface ThreadDto {
  id: string;
  kind: "personal" | "ops" | "overseer";
  user_id: string | null;
  title: string | null;
  summary: string | null;
  updated_at: string;
  message_count?: number;
}

export interface MessageDto {
  id: string;
  thread_id: string;
  seq: number;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_calls: unknown;
  tool_name: string | null;
  model: string | null;
  created_at: string;
}

export interface McpToolDto {
  id: string;
  server_name: string;
  tool_name: string;
  description: string | null;
  risk_tier: Tier;
  risk_kind: RiskKind;
  required_role: PlatformRole;
  enabled: boolean;
}

export interface McpServerDto {
  name: string;
  display_name: string | null;
  description: string | null;
  version: string;
  owner: string;
  status: "active" | "inactive" | "disabled" | "error";
  transport: "stdio" | "http";
  command: string | null;
  failure_count: number;
  last_health_at: string | null;
  last_error: string | null;
  /** Plain-language usage guide for the team (FR-9). */
  usage_guide?: string | null;
  guide_generated_at?: string | null;
  tools?: McpToolDto[];
}

export interface AuditEntryDto {
  id: string;
  at: string;
  actor_id: string | null;
  actor_name: string | null;
  on_behalf_of: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  inputs: unknown;
  before_values: unknown;
  result: "ok" | "error" | "blocked" | "pending";
  detail: string | null;
  thread_id: string | null;
}

export interface UsageRowDto {
  id: string;
  at: string;
  role: ModelRole;
  provider: string;
  model: string;
  category: UsageCategory;
  input_tokens: number;
  output_tokens: number;
  cost_usd: string;
  status: string;
}

export interface SpendSummary {
  month: string;
  spent_usd: number;
  limit_usd: number;
  percent: number;
  by_category: Record<string, number>;
  by_role: Record<string, number>;
  alerts_hit: number[];
  blocked_categories: string[];
}

export interface UserDto {
  id: string;
  name: string;
  platform_role: PlatformRole;
  is_owner: boolean;
  level: number | null;
  timezone: string;
}

/** Server-sent events emitted by the chat endpoint. */
export type SseEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; server: string; tool: string; args: unknown; risk_tier: Tier }
  | { type: "tool_result"; server: string; tool: string; result: unknown; truncated: boolean }
  | { type: "approval_needed"; approval_id: string; title: string; body: string; risk_label: RiskLabel; tier: Tier }
  | { type: "blocked"; reason: string }
  | { type: "usage"; role: ModelRole; model: string; cost_usd: number; tokens_in: number; tokens_out: number }
  | { type: "done"; message_id: string }
  | { type: "error"; message: string };
