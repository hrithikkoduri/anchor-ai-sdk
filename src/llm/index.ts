/**
 * LLM factory — options in, client out.
 *
 * No environment access here (publishable-ready rule): the consumer passes
 * plain options — an app hands in its own config object, this module never
 * looks one up.
 */
import {
  OpenAICompatibleClient,
  type OpenAICompatibleOptions,
} from "./openai-compatible.js";
import type { LLMClient } from "./types.js";
import { AnthropicClient } from "./anthropic.js";
import { isAnthropicBaseUrl } from "./anthropic-wire.js";

export * from "./types.js";
export * from "./structured.js";
export * from "./catalog.js";
export { OpenAICompatibleClient, LLMApiError, StreamDroppedError } from "./openai-compatible.js";
export type { OpenAICompatibleOptions } from "./openai-compatible.js";
export { AnthropicClient, type AnthropicClientOptions } from "./anthropic.js";
export { anthropicPrice, isAnthropicBaseUrl, type AnthropicPrice } from "./anthropic-wire.js";

export interface LLMOptions {
  baseUrl: string;
  apiKey: string | undefined;
  model: string | undefined;
  priceInPerMTok?: number;
  priceOutPerMTok?: number;
  /** USD per million cached input tokens (prompt-cache reads). */
  priceCacheReadPerMTok?: number;
  /** Ask the provider for a usage block carrying the real cost (OpenRouter). */
  includeUsageCost?: boolean;
  /** Emit explicit prompt-cache breakpoints for providers that support them. */
  promptCache?: OpenAICompatibleOptions["promptCache"];
  /** Default reasoning budget; per-request `reasoningEffort` wins. */
  reasoningEffort?: OpenAICompatibleOptions["reasoningEffort"];
  /** Wire shape for reasoning effort; inferred from `baseUrl` when unset. */
  reasoningFormat?: OpenAICompatibleOptions["reasoningFormat"];
  /** Replay reasoning during tool loops; default `false` (off). */
  reasoningPassback?: OpenAICompatibleOptions["reasoningPassback"];
  /** Whether the gateway accepts `tool_choice`; default `true`. */
  supportsToolChoice?: OpenAICompatibleOptions["supportsToolChoice"];
  /**
   * How requests reach an OpenAI-compatible endpoint; default global `fetch`.
   * For gateways that authenticate another way, e.g. AWS SigV4 on Bedrock:
   * the function replaces the bearer header with its own.
   */
  fetchImpl?: OpenAICompatibleOptions["fetchImpl"];
}

export function createLLMClient(opts: LLMOptions): LLMClient {
  if (!opts.apiKey) {
    throw new Error(
      "LLM_API_KEY is not set — add it to .env (any OpenAI-compatible provider; OpenRouter by default)",
    );
  }
  if (!opts.model) {
    throw new Error("LLM_MODEL is not set — e.g. deepseek/deepseek-v4.1-flash");
  }
  // Anthropic's own endpoint gets the native client: caching, effort and
  // thinking only work there.
  if (isAnthropicBaseUrl(opts.baseUrl)) {
    return new AnthropicClient({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: opts.model,
      ...(opts.promptCache !== undefined ? { promptCache: opts.promptCache } : {}),
      ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.priceInPerMTok !== undefined ? { priceInPerMTok: opts.priceInPerMTok } : {}),
      ...(opts.priceOutPerMTok !== undefined ? { priceOutPerMTok: opts.priceOutPerMTok } : {}),
      ...(opts.priceCacheReadPerMTok !== undefined ? { priceCacheReadPerMTok: opts.priceCacheReadPerMTok } : {}),
    });
  }
  return new OpenAICompatibleClient({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    priceInPerMTok: opts.priceInPerMTok,
    priceOutPerMTok: opts.priceOutPerMTok,
    priceCacheReadPerMTok: opts.priceCacheReadPerMTok,
    includeUsageCost: opts.includeUsageCost,
    promptCache: opts.promptCache,
    reasoningEffort: opts.reasoningEffort,
    reasoningFormat: opts.reasoningFormat,
    reasoningPassback: opts.reasoningPassback,
    supportsToolChoice: opts.supportsToolChoice,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
