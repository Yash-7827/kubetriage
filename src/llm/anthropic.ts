import Anthropic from "@anthropic-ai/sdk";
import { MessagesProvider, type Effort } from "./messages-provider.js";
import type { Price } from "./types.js";

export interface AnthropicProviderOptions {
  model: string;
  effort: Effort;
  price?: Price | undefined;
  /** Defaults to the SDK's credential resolution (ANTHROPIC_API_KEY, `ant auth login`, ...). */
  apiKey?: string | undefined;
}

/** Default provider: the first-party Claude API, with server-side refusal fallback enabled. */
export function anthropicProvider(opts: AnthropicProviderOptions): MessagesProvider {
  const client = opts.apiKey === undefined ? new Anthropic() : new Anthropic({ apiKey: opts.apiKey });
  return new MessagesProvider({ name: "anthropic", client, model: opts.model, effort: opts.effort, price: opts.price, refusalFallback: true });
}
