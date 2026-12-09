import type { Price, Usage } from "./types.js";

/**
 * First-party list prices, USD per million tokens (cache writes are the 5-minute TTL rate,
 * 1.25x input). Bedrock is billed by AWS at its own rates: costs reported for Bedrock are
 * estimates at these prices unless KUBETRIAGE_LLM_PRICE overrides them.
 */
const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/** "anthropic.claude-opus-5-5", "global.anthropic.claude-opus-5-5" -> "claude-opus-5-5". */
export function baseModelId(model: string): string {
  const i = model.lastIndexOf("anthropic.");
  return i === -1 ? model : model.slice(i + "anthropic.".length);
}

export function priceFor(model: string): Price | undefined {
  return PRICES[baseModelId(model)];
}

export function costUsd(usage: Usage, price: Price): number {
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheReadTokens * price.cacheRead +
      usage.cacheWriteTokens * price.cacheWrite) /
    1_000_000
  );
}
