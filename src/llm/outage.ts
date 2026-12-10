import { LlmError, type Price, type Provider } from "./types.js";

export const SIMULATED_OUTAGE_MESSAGE = "simulated LLM outage (--simulate-llm-outage / KUBETRIAGE_SIMULATE_LLM_OUTAGE)";

/**
 * A provider that is always down. `--simulate-llm-outage` swaps it in for the real one, so the
 * agent's real error path runs and triage must return the rules-only report flagged
 * `llm_unavailable` (SOW §8, §10). It makes no network call and costs nothing.
 */
export function outageProvider(): Provider {
  const price: Price = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  return {
    name: "outage",
    model: "none",
    price,
    complete: () => Promise.reject(new LlmError("unavailable", SIMULATED_OUTAGE_MESSAGE)),
  };
}
