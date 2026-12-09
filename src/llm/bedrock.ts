import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { MessagesProvider, type Effort } from "./messages-provider.js";
import type { Price } from "./types.js";

export interface BedrockProviderOptions {
  /** Bedrock model id, e.g. "anthropic.claude-sonnet-5-5". */
  model: string;
  effort: Effort;
  /** Defaults to AWS_REGION / AWS_DEFAULT_REGION. */
  region?: string | undefined;
  /** Bedrock prices differ from first-party; set this for accurate cost reporting. */
  price?: Price | undefined;
}

/**
 * Amazon Bedrock through the Mantle (Messages API) endpoint, for data residency (SOW §7).
 * Credentials come from the AWS chain (env, profile, instance role). Server-side refusal
 * fallback is not available on Bedrock, so a refusal becomes the agent's fallback path.
 */
export function bedrockProvider(opts: BedrockProviderOptions): MessagesProvider {
  const client = new AnthropicBedrockMantle(opts.region === undefined ? {} : { awsRegion: opts.region });
  return new MessagesProvider({ name: "bedrock", client, model: opts.model, effort: opts.effort, price: opts.price, refusalFallback: false });
}
