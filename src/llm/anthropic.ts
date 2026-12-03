/**
 * Claude on Anthropic's own Messages API, through the official SDK — the
 * native path, where prompt caching, effort and thinking work (the OpenAI
 * compatibility endpoint ignores all three).
 *
 * Thinking: adaptive, summarized so traces show it, and replayed unchanged on
 * the next request. The engine rebuilds part of its history every turn (the
 * turn-scoped block moves), which invalidates a replayed block on the 5.x
 * models; `drop_block` makes the API drop such a block instead of failing the
 * request. Caching: `cache_control` goes on the engine's breakpoints when
 * `promptCache` is on.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  anthropicOrigin,
  anthropicPrice,
  cacheControlFor,
  effortFor,
  fromWire,
  toolChoiceFor,
  tailCacheControlFor,
  toWire,
  toWireTools,
  usageFrom,
  type AnthropicPrice,
} from "./anthropic-wire.js";
import { LLMApiError, StreamDroppedError } from "./openai-compatible.js";
import type {
  LLMClient,
  LLMRequest,
  LLMResponse,
  PromptCacheSetting,
  ReasoningEffort,
} from "./types.js";

/** Lets the request set `thinking.block_binding`. */
const BLOCK_BINDING_BETA = "thinking-binding-controls-2026-08-01";

export interface AnthropicClientOptions {
  apiKey: string;
  model: string;
  /** Default https://api.anthropic.com (a trailing /v1 is fine). */
  baseUrl?: string;
  promptCache?: PromptCacheSetting;
  /** Default effort; a request's `reasoningEffort` wins. Unset: the model's default. */
  reasoningEffort?: ReasoningEffort;
  /** Price overrides; otherwise the list price for the model (anthropic-wire.ts). */
  priceInPerMTok?: number;
  priceOutPerMTok?: number;
  priceCacheReadPerMTok?: number;
  /** Output ceiling when a request sets none. Default 32000. */
  maxTokens?: number;
  /** A stream that dies mid-answer is the same call made again, up to this many times. Default 2. */
  streamRetries?: number;
  /** Retries the SDK makes for 408/409/429/5xx and connection errors before a stream starts. Default 2. */
  maxRetries?: number;
  timeoutMs?: number;
}

export class AnthropicClient implements LLMClient {
  readonly model: string;
  /** Thinking blocks ride the tool loop and are replayed unchanged. */
  readonly reasoningPassback = "anthropic" as const;
  readonly supportsToolChoice = true;
  private readonly client: Anthropic;
  private readonly price: AnthropicPrice | undefined;

  constructor(private readonly opts: AnthropicClientOptions) {
    this.model = opts.model;
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      baseURL: anthropicOrigin(opts.baseUrl ?? "https://api.anthropic.com"),
      maxRetries: opts.maxRetries ?? 2,
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    });
    const list = anthropicPrice(opts.model);
    this.price =
      opts.priceInPerMTok !== undefined && opts.priceOutPerMTok !== undefined
        ? { in: opts.priceInPerMTok, out: opts.priceOutPerMTok, cacheRead: opts.priceCacheReadPerMTok ?? opts.priceInPerMTok * 0.1 }
        : list;
  }

  complete(req: LLMRequest, opts?: { signal?: AbortSignal }): Promise<LLMResponse> {
    return this.run(req, undefined, opts);
  }

  stream(
    req: LLMRequest,
    onDelta: (delta: string) => void,
    opts?: { signal?: AbortSignal; onReasoning?: (delta: string) => void },
  ): Promise<LLMResponse> {
    return this.run(req, onDelta, opts);
  }

  private params(req: LLMRequest) {
    const { system, messages } = toWire(req.messages, req.cacheBreakpoints ?? [0], cacheControlFor(this.opts.promptCache), tailCacheControlFor(this.opts.promptCache));
    const tools = toWireTools(req.tools, req.messages);
    const toolChoice = toolChoiceFor(req.toolChoice);
    const effort = effortFor(req.reasoningEffort ?? this.opts.reasoningEffort);
    const format =
      req.responseFormat?.type === "json_schema"
        ? { type: "json_schema" as const, schema: req.responseFormat.schema }
        : undefined;
    // No temperature or seed: the 5.x models reject non-default sampling.
    return {
      model: this.model,
      max_tokens: req.maxTokens ?? this.opts.maxTokens ?? 32_000,
      ...(system.length > 0 ? { system } : {}),
      messages,
      ...(tools ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      thinking: { type: "adaptive" as const, display: "summarized" as const, block_binding: { prefix_mismatch_behavior: "drop_block" as const } },
      ...(effort || format ? { output_config: { ...(effort ? { effort } : {}), ...(format ? { format } : {}) } } : {}),
      betas: [BLOCK_BINDING_BETA],
    };
  }

  private async run(
    req: LLMRequest,
    onDelta: ((delta: string) => void) | undefined,
    opts?: { signal?: AbortSignal; onReasoning?: (delta: string) => void },
  ): Promise<LLMResponse> {
    const params = this.params(req);
    const retries = this.opts.streamRetries ?? 2;
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = this.client.beta.messages.stream(params, opts?.signal ? { signal: opts.signal } : undefined);
        for await (const event of stream) {
          if (event.type !== "content_block_delta") continue;
          if (event.delta.type === "text_delta") onDelta?.(event.delta.text);
          else if (event.delta.type === "thinking_delta") opts?.onReasoning?.(event.delta.thinking);
        }
        const message = await stream.finalMessage();
        const parsed = fromWire(message);
        return {
          text: parsed.text,
          ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
          ...(parsed.reasoningDetails.length ? { reasoningDetails: parsed.reasoningDetails } : {}),
          toolCalls: parsed.toolCalls,
          usage: usageFrom(message.usage, this.price),
          model: message.model,
          provider: "anthropic",
          ...(parsed.finishReason ? { finishReason: parsed.finishReason } : {}),
          latencyMs: Date.now() - started,
        };
      } catch (error) {
        if (opts?.signal?.aborted) throw error;
        // A status error is the API's answer; the SDK has already retried what is retryable.
        if (error instanceof Anthropic.APIError && error.status !== undefined) {
          throw new LLMApiError(error.status, error.message.slice(0, 2000));
        }
        // Anything else is the stream dying mid-answer: nothing has acted on it, so make the call again.
        if (attempt >= retries) throw new StreamDroppedError(error);
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  }
}
