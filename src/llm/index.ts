import type { LlmConfig } from "../config.js";
import { anthropicProvider } from "./anthropic.js";
import { bedrockProvider } from "./bedrock.js";
import type { Provider } from "./types.js";

export * from "./types.js";
export { costUsd, priceFor } from "./pricing.js";

/** The provider chosen by config (SOW §5: one interface, provider set by config). */
export function createProvider(cfg: LlmConfig): Provider {
  return cfg.provider === "bedrock"
    ? bedrockProvider({ model: cfg.model, effort: cfg.effort, region: cfg.region, price: cfg.price })
    : anthropicProvider({ model: cfg.model, effort: cfg.effort, price: cfg.price });
}
export { outageProvider, SIMULATED_OUTAGE_MESSAGE } from "./outage.js";
