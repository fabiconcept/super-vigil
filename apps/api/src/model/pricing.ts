/**
 * USD per 1M tokens. Overridable per model via settings.pricing if a
 * provider changes prices — defaults cover the starting choices in PRD §6.
 */
const PRICE_TABLE: Record<string, { input: number; output: number }> = {
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-5.5": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 3, output: 15 },
  "claude-sonnet-5.5": { input: 3, output: 15 },
  "claude-haiku-5": { input: 1, output: 5 },
  "claude-haiku-5.5": { input: 1, output: 5 },
  "grok-4": { input: 3, output: 15 },
  "grok-4-mini": { input: 0.3, output: 0.5 },
  "deepseek-chat": { input: 0.27, output: 1.1 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
  "qwen-max": { input: 1.6, output: 6.4 },
  "qwen-plus": { input: 0.4, output: 1.2 },
};

const FALLBACK_PRICE = { input: 3, output: 15 };

export function costUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const price = PRICE_TABLE[model] ?? FALLBACK_PRICE;
  return (
    (inputTokens / 1_000_000) * price.input +
    (outputTokens / 1_000_000) * price.output
  );
}
