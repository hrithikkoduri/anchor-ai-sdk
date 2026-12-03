/**
 * A model on the OpenAI Responses API — one streamed POST to /responses.
 *
 * For providers whose Chat Completions endpoint drops what the model thought
 * (Amazon Ergo on Bedrock reports reasoning tokens there but never their
 * text). Here each turn streams a reasoning summary, shown as the turn's
 * reasoning, and the encrypted thinking is replayed on the next request
 * (responses-wire.ts). Nothing is stored on the provider (`store: false`).
 *
 * Retries and stream handling are the shared transport's (sse.ts); a custom
 * `fetchImpl` carries any other authentication, such as AWS SigV4.
 */
import { applyEvent, emptyState, finish, requestBody, type Prices } from "./responses-wire.js";
import { consumeSse, withStreamRetries } from "./sse.js";
import type { LLMClient, LLMRequest, LLMResponse, PromptCacheSetting, ReasoningEffort, ReasoningPassback } from "./types.js";

export interface OpenAIResponsesOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** USD per million tokens — enables costUsd accounting when both are set. */
  priceInPerMTok?: number;
  priceOutPerMTok?: number;
  /** USD per million cached input tokens read; falls back to priceInPerMTok. */
  priceCacheReadPerMTok?: number;
  /** USD per million input tokens written to the cache; falls back to priceInPerMTok. */
  priceCacheWritePerMTok?: number;
  /** Default reasoning effort; a request's `reasoningEffort` wins. */
  reasoningEffort?: ReasoningEffort;
  /** Replay the model's reasoning items on later requests. Default true. */
  reasoningPassback?: boolean;
  /** Whether the provider honours `tool_choice`. Default true. */
  supportsToolChoice?: boolean;
  /** A stream that dies mid-flight is made again up to this many times. Default 2. */
  streamRetries?: number;
  /** How long a stream may send nothing before it counts as dead. Default 120 000 ms. */
  streamIdleMs?: number;
  /** How requests are sent; default global `fetch`. The hook for gateways that sign requests (AWS SigV4). */
  fetchImpl?: typeof fetch;
  /**
   * Mark the request's cache breakpoints (Amazon Bedrock's explicit prompt
   * cache, `prompt_cache_breakpoint`). Bedrock's implicit cache reuses only a
   * prompt that ends where an earlier one did, and an agent's requests end
   * with a block that changes every turn, so without markers they never hit.
   */
  promptCache?: PromptCacheSetting;
  /** Test seams. */
  retryBaseDelayMs?: number;
  maxRetries?: number;
}

export class OpenAIResponsesClient implements LLMClient {
  readonly model: string;
  readonly reasoningPassback: ReasoningPassback;
  readonly supportsToolChoice: boolean;
  private readonly prices: Prices;

  constructor(private readonly opts: OpenAIResponsesOptions) {
    this.model = opts.model;
    this.reasoningPassback = opts.reasoningPassback === false ? false : "responses";
    this.supportsToolChoice = opts.supportsToolChoice ?? true;
    this.prices = {
      ...(opts.priceInPerMTok !== undefined ? { in: opts.priceInPerMTok } : {}),
      ...(opts.priceOutPerMTok !== undefined ? { out: opts.priceOutPerMTok } : {}),
      ...(opts.priceCacheReadPerMTok !== undefined ? { cacheRead: opts.priceCacheReadPerMTok } : {}),
      ...(opts.priceCacheWritePerMTok !== undefined ? { cacheWrite: opts.priceCacheWritePerMTok } : {}),
    };
  }

  complete(req: LLMRequest, opts: { signal?: AbortSignal } = {}): Promise<LLMResponse> {
    return this.stream(req, () => undefined, opts);
  }

  stream(
    req: LLMRequest,
    onDelta: (delta: string) => void,
    callOpts: { signal?: AbortSignal; onReasoning?: (delta: string) => void } = {},
  ): Promise<LLMResponse> {
    const started = Date.now();
    const body = requestBody(req, {
      model: this.model,
      ...(this.opts.reasoningEffort !== undefined ? { reasoningEffort: this.opts.reasoningEffort } : {}),
      passback: this.reasoningPassback !== false,
      ...(this.opts.promptCache ? { markCache: true } : {}),
    });
    const retryBaseDelayMs = this.opts.retryBaseDelayMs ?? 1000;
    const signal = callOpts.signal ? { signal: callOpts.signal } : {};
    return withStreamRetries(
      async () => {
        const state = emptyState();
        await consumeSse(
          {
            fetchImpl: this.opts.fetchImpl ?? fetch,
            url: `${this.opts.baseUrl}/responses`,
            apiKey: this.opts.apiKey,
            body,
            maxRetries: this.opts.maxRetries ?? 3,
            retryBaseDelayMs,
            streamIdleMs: this.opts.streamIdleMs ?? 120_000,
            ...signal,
          },
          (payload) => {
            let event: Parameters<typeof applyEvent>[0];
            try {
              event = JSON.parse(payload) as Parameters<typeof applyEvent>[0];
            } catch {
              return; // tolerate a malformed fragment rather than killing the turn
            }
            applyEvent(event, state, this.model, { onDelta, ...(callOpts.onReasoning ? { onReasoning: callOpts.onReasoning } : {}) });
          },
        );
        return finish(state, { model: this.model, prices: this.prices, started });
      },
      { ...signal, streamRetries: this.opts.streamRetries ?? 2, retryBaseDelayMs },
    );
  }
}
