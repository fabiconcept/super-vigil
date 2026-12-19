/**
 * Secret scrubbing (PRD §6/§8): nothing that looks like a credential leaves
 * the service — not in prompts, tool output, audit inputs or logs.
 * All patterns target the *value*, keeping surrounding context readable.
 */

export interface ScrubRule {
  kind: string;
  pattern: RegExp;
}

export const SCRUB_RULES: ScrubRule[] = [
  // Private key blocks
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  // Connection strings with credentials: postgres://user:pass@host
  { kind: "connection-string", pattern: /\b([a-z][a-z0-9+.-]*):\/\/([^:\s/]+):([^@\s]+)@/gi },
  // Authorization headers
  { kind: "authorization", pattern: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g },
  // JWTs
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Provider-specific keys
  { kind: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "openai-key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { kind: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { kind: "resend-key", pattern: /\bre_[A-Za-z0-9]{20,}\b/g },
  { kind: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  // key: value / key=value assignments for sensitive names
  {
    kind: "assignment",
    pattern:
      /(?<![A-Za-z0-9])(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|session|credential)(["']?\s*[:=]\s*["']?)([^\s"'&,;)}\]]{6,})/gi,
  },
];

const REDACTED = (kind: string) => `[REDACTED:${kind}]`;

/** Scrubs credentials from a string. Idempotent. */
export function scrub(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of SCRUB_RULES) {
    // Reset lastIndex for safety with global regexes reused across calls.
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, (match, ...groups) => {
      if (rule.kind === "connection-string") {
        // keep scheme://user:***@host
        return `${groups[0]}://${groups[1]}:${REDACTED("password")}@`;
      }
      if (rule.kind === "assignment") {
        // keep `password: ` prefix, redact the value
        return `${groups[0]}${groups[1]}${REDACTED(rule.kind)}`;
      }
      if (rule.kind === "authorization") {
        return `${groups[0]} ${REDACTED("token")}`;
      }
      return REDACTED(rule.kind);
    });
  }
  return out;
}

/** Key names whose string values are redacted outright in structured data. */
const SENSITIVE_KEY =
  /^(password|passwd|pwd|secret|secrets|token|tokens|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|session|credential|credentials|authorization|auth|cookie|set-cookie)$/i;

/** Deep-scrubs every string in a JSON-ish value (audit inputs, payloads). */
export function scrubValue<T>(value: T): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(k) && typeof v === "string") {
        out[k] = "[REDACTED:key]";
      } else {
        out[k] = scrubValue(v);
      }
    }
    return out as T;
  }
  return value;
}
