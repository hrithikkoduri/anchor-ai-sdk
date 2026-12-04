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
import { OpenAIResponsesClient } from "./openai-responses.js";
import { isAnthropicBaseUrl, type AnthropicPrice } from "./anthropic-wire.js";

export * from "./types.js";
export * from "./structured.js";
export * from "./catalog.js";
export { OpenAICompatibleClient, LLMApiError, StreamDroppedError } from "./openai-compatible.js";
export type { OpenAICompatibleOptions } from "./openai-compatible.js";
export { OpenAIResponsesClient, type OpenAIResponsesOptions } from "./openai-responses.js";
export { AnthropicClient, type AnthropicClientOptions } from "./anthropic.js";
export { isAnthropicBaseUrl, type AnthropicPrice } from "./anthropic-wire.js";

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
  /** Send each request's `cacheKey` as `prompt_cache_key` (Fireworks, OpenAI); chat wire only. */
  sendCacheKey?: boolean;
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
  /**
   * Which OpenAI wire to speak: `"chat"` (Chat Completions, the default) or
   * `"responses"` (the Responses API, for providers whose Chat Completions
   * endpoint drops the model's reasoning, such as Amazon Ergo on Bedrock).
   */
  api?: "chat" | "responses";
  /** USD per million input tokens written to the cache (Responses and Anthropic); falls back to their own default. */
  priceCacheWritePerMTok?: number;
  /** Higher rates for a call whose prompt is over `abovePromptTokens` (Anthropic only: Haiku 5.5 over 100K). */
  priceLongContext?: { abovePromptTokens: number; inPerMTok: number; outPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number };
}

/** The Anthropic client's price from the flat options; none without both an input and an output rate. */
function anthropicPriceFrom(opts: LLMOptions): AnthropicPrice | undefined {
  if (opts.priceInPerMTok === undefined || opts.priceOutPerMTok === undefined) return undefined;
  const long = opts.priceLongContext;
  return {
    in: opts.priceInPerMTok,
    out: opts.priceOutPerMTok,
    ...(opts.priceCacheReadPerMTok !== undefined ? { cacheRead: opts.priceCacheReadPerMTok } : {}),
    ...(opts.priceCacheWritePerMTok !== undefined ? { cacheWrite: opts.priceCacheWritePerMTok } : {}),
    ...(long
      ? {
          longContext: {
            above: long.abovePromptTokens,
            in: long.inPerMTok,
            out: long.outPerMTok,
            ...(long.cacheReadPerMTok !== undefined ? { cacheRead: long.cacheReadPerMTok } : {}),
            ...(long.cacheWritePerMTok !== undefined ? { cacheWrite: long.cacheWritePerMTok } : {}),
          },
        }
      : {}),
  };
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
    const price = anthropicPriceFrom(opts);
    return new AnthropicClient({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: opts.model,
      ...(opts.promptCache !== undefined ? { promptCache: opts.promptCache } : {}),
      ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(price ? { price } : {}),
    });
  }
  if (opts.api === "responses") {
    return new OpenAIResponsesClient({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: opts.model,
      ...(opts.priceInPerMTok !== undefined ? { priceInPerMTok: opts.priceInPerMTok } : {}),
      ...(opts.priceOutPerMTok !== undefined ? { priceOutPerMTok: opts.priceOutPerMTok } : {}),
      ...(opts.priceCacheReadPerMTok !== undefined ? { priceCacheReadPerMTok: opts.priceCacheReadPerMTok } : {}),
      ...(opts.priceCacheWritePerMTok !== undefined ? { priceCacheWritePerMTok: opts.priceCacheWritePerMTok } : {}),
      ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.reasoningPassback === false ? { reasoningPassback: false } : {}),
      ...(opts.supportsToolChoice !== undefined ? { supportsToolChoice: opts.supportsToolChoice } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.promptCache ? { promptCache: opts.promptCache } : {}),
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
    ...(opts.sendCacheKey ? { sendCacheKey: true } : {}),
    reasoningEffort: opts.reasoningEffort,
    reasoningFormat: opts.reasoningFormat,
    reasoningPassback: opts.reasoningPassback,
    supportsToolChoice: opts.supportsToolChoice,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
