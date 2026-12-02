/**
 * OpenAI-compatible LLM client — one POST to /chat/completions.
 *
 * ONE wire path: every request streams (`stream: true`); `complete()` is a
 * thin aggregate over `stream()`. A single parser (SSE chunks + tool-call
 * fragment assembly) can't drift against itself, and token-level deltas feed
 * the trace and the chat SSE (step 18) for free.
 *
 * Deliberately raw `fetch`, no SDK: the protocol is stable, and we need our
 * own retry policy, latency measurement, and cost accounting for the trace
 * and the $ budgets. Works with OpenRouter, OpenAI, Groq, Together, local
 * llama.cpp servers — anything speaking the same shape.
 *
 * Retry policy: 429 and 5xx are retried with exponential backoff + jitter
 * while ESTABLISHING the call; other 4xx are deterministic and throw
 * immediately (a bad key retried three times is just a slower error). A
 * stream that dies mid-flight (the connection cut, or no bytes for
 * `streamIdleMs`) is the same call made again, up to `streamRetries` times:
 * nothing has acted on a response that never finished, so the retry is safe.
 * The deltas of the cut attempt were already delivered, so a consumer that
 * renders them sees the answer start again. A stream that still dies after
 * its retries throws, and the caller's abort is never retried.
 */
import type {
  LLMClient,
  LLMMessage,
  LLMRequest,
  LLMResponse,
  LLMToolCall,
  LLMUsage,
  PromptCacheSetting,
  ReasoningEffort,
  ReasoningPassback,
} from "./types.js";

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** USD per million tokens — enables costUsd accounting when both are set. */
  priceInPerMTok?: number;
  priceOutPerMTok?: number;
  /**
   * USD per million CACHED input tokens (prompt-cache reads). Falls back to
   * priceInPerMTok when unset — cache hits then just cost the same as misses.
   */
  priceCacheReadPerMTok?: number;
  /**
   * Ask the provider for a usage block that includes the real cost
   * (OpenRouter's `usage: { include: true }`). Provider-reported cost beats
   * the price table whenever it is present.
   */
  includeUsageCost?: boolean;
  /**
   * Emit explicit prompt-cache breakpoints. `true` marks the stable system
   * prefix; the engine supplies additional stable-prefix indexes. Use only
   * with providers that accept Anthropic-style `cache_control` fields.
   */
  promptCache?: PromptCacheSetting;
  /**
   * Default reasoning budget for calls that do not set one per request.
   * Ignored by non-reasoning models.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Wire shape for `reasoningEffort`:
   * - `"openrouter"` sends `reasoning: { effort }`
   * - `"openai"` sends `reasoning_effort`
   *
   * Default: inferred from `baseUrl` (`openrouter.ai` → openrouter, otherwise
   * openai). Set it explicitly for a gateway that speaks the other shape.
   */
  reasoningFormat?: "openrouter" | "openai";
  /**
   * Replay each assistant turn's reasoning on later requests in the tool
   * loop: `"deepseek"` sends `reasoning_content`, `"openrouter"` sends
   * `reasoning_details` (falling back to `reasoning` text), `"gemini"` signs
   * tool calls. Default: `"gemini"` on Google's Gemini endpoint, else `false`
   * (nothing is sent and the request body is unchanged).
   */
  reasoningPassback?: ReasoningPassback;
  /**
   * Whether this gateway accepts `tool_choice`. Default true (the
   * OpenAI-compatible wire supports it); set false for an upstream that
   * rejects the field, and the engine will use a prompt-only nudge instead.
   */
  supportsToolChoice?: boolean;
  /**
   * How many times a stream that dies mid-flight (the connection cut, or
   * silent for `streamIdleMs`) is made again before the call fails. Default 2.
   */
  streamRetries?: number;
  /**
   * How long a stream may send nothing before it counts as dead and is made
   * again. Default 120 000 ms: a provider that stalls holds a connection open
   * far longer than any pause between real chunks.
   */
  streamIdleMs?: number;
  /** How requests are sent; default global `fetch`. A test seam, and the hook for gateways that sign requests (AWS SigV4). */
  fetchImpl?: typeof fetch;
  /** Test seams. */
  retryBaseDelayMs?: number;
  maxRetries?: number;
}

/** A stream that died before its response finished: the call is made again. */
export class StreamDroppedError extends Error {
  constructor(readonly cause: unknown) {
    super(`the response stream ended before it finished: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "StreamDroppedError";
  }
}

export class LLMApiError extends Error {
  constructor(
    readonly status: number,
    readonly bodyExcerpt: string,
  ) {
    super(`LLM API error ${status}: ${bodyExcerpt}`);
    this.name = "LLMApiError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One SSE chunk's shape — loosely typed; providers differ at the edges. */
interface ChatChunk {
  model?: string;
  /** OpenRouter reports the upstream; a direct API usually omits this. */
  provider?: string | { name?: string };
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning?: unknown;
      reasoning_content?: unknown;
      reasoning_details?: ReasoningDetailChunk[];
      tool_calls?: Array<{
        /** Gemini leaves it out: each call arrives whole, with its own id. */
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
        /** Gemini: `{ google: { thought_signature } }`, owed back on the next request. */
        extra_content?: Record<string, unknown>;
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    prompt_tokens_details?: { cached_tokens?: number };
    /** OpenRouter, with usage.include: the real cost of this call, in USD. */
    cost?: number;
  } | null;
}

/** One streamed `reasoning_details` fragment; other fields pass through. */
interface ReasoningDetailChunk {
  type?: string;
  text?: string;
  summary?: string;
  index?: number;
  [field: string]: unknown;
}

interface StreamState {
  text: string;
  reasoning: string;
  /** Only collected when the client replays them (`"openrouter"`). */
  reasoningDetails?: ReasoningDetailChunk[];
  toolCalls: Map<number, { id: string; name: string; arguments: string; extraContent?: Record<string, unknown> }>;
  /** The index the last unindexed call fragment went to. */
  lastIndex: number;
  usage?: NonNullable<ChatChunk["usage"]>;
  model?: string;
  provider?: string;
  finishReason?: string;
}

function normalizeContent(content: unknown): string {
  if (typeof content === "string") return content;
  // Some providers send an array of parts (multimodal era); keep the text parts.
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "string"
          ? part
          : typeof (part as { text?: unknown })?.text === "string"
            ? (part as { text: string }).text
            : "",
      )
      .join("");
  }
  return "";
}

/**
 * Our LLMMessage shape carries tool calls flat ({id, name, arguments}); the
 * wire wants the OpenAI nesting ({id, type:"function", function:{...}}), and
 * tool results must reference tool_call_id. Convert at the boundary — the
 * rest of the codebase never sees wire shapes.
 */
interface WireCacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
}

function cacheControlFor(
  setting: PromptCacheSetting | undefined,
): WireCacheControl | undefined {
  if (!setting) return undefined;
  if (setting === true) return { type: "ephemeral" };
  return {
    type: "ephemeral",
    ...(setting.ttl ? { ttl: setting.ttl } : {}),
  };
}

function textWithCache(
  text: string,
  cache: WireCacheControl | undefined,
): unknown {
  return cache
    ? [{ type: "text", text, cache_control: cache }]
    : text;
}

/**
 * Fragments of one block share an `index`: string fields concatenate, the
 * rest (signature, format, id) take the latest value.
 */
function mergeReasoningDetails(
  into: ReasoningDetailChunk[],
  fragments: ReasoningDetailChunk[],
): void {
  for (const fragment of fragments) {
    const existing =
      typeof fragment.index === "number"
        ? into.find((detail) => detail.index === fragment.index)
        : undefined;
    if (!existing) {
      into.push({ ...fragment });
      continue;
    }
    for (const [field, value] of Object.entries(fragment)) {
      if (value === undefined || value === null) continue;
      const before = existing[field];
      existing[field] =
        (field === "text" || field === "summary" || field === "data") &&
        typeof before === "string" &&
        typeof value === "string"
          ? before + value
          : value;
    }
  }
}

/** Google's OpenAI-compatible Gemini endpoint. */
export const isGeminiBaseUrl = (baseUrl: string): boolean => /generativelanguage\.googleapis\.com/.test(baseUrl);

/**
 * Google's documented placeholder for a function call Gemini did not make (an
 * earlier model's, in a thread that moved to Gemini): Gemini requires a
 * signature on the first call of each step, and accepts this one there.
 */
export const GEMINI_PLACEHOLDER_SIGNATURE = "skip_thought_signature_validator";

/**
 * What goes back with a tool call: its own `extra_content` always (only the
 * provider that sent it sends one), else, for Gemini, the placeholder on the
 * step's first call.
 */
function extraContentFor(
  call: LLMToolCall,
  position: number,
  passback: ReasoningPassback,
): Record<string, unknown> | undefined {
  if (call.extraContent) return call.extraContent;
  if (passback === "gemini" && position === 0)
    return { google: { thought_signature: GEMINI_PLACEHOLDER_SIGNATURE } };
  return undefined;
}

/** The slot of a call fragment that came without an index: the last call's, unless its id says it is a new call. */
function unindexedSlot(state: StreamState, id: string | undefined): number {
  const last = state.toolCalls.get(state.lastIndex);
  if (!last) return state.lastIndex;
  return id && last.id !== "" && id !== last.id ? state.toolCalls.size : state.lastIndex;
}

function reasoningFields(
  message: LLMMessage,
  passback: ReasoningPassback,
): Record<string, unknown> {
  if (passback === "deepseek")
    return message.reasoning !== undefined
      ? { reasoning_content: message.reasoning }
      : {};
  if (passback === "openrouter") {
    if (message.reasoningDetails?.length)
      return { reasoning_details: message.reasoningDetails };
    return message.reasoning !== undefined
      ? { reasoning: message.reasoning }
      : {};
  }
  return {};
}

function toWireMessages(
  messages: LLMMessage[],
  promptCache?: PromptCacheSetting,
  breakpoints?: number[],
  passback: ReasoningPassback = false,
): unknown[] {
  const cache = cacheControlFor(promptCache);
  const marked = new Set(
    cache ? (breakpoints?.length ? breakpoints : [0]) : [],
  );
  return messages.map((m, index) => {
    const marker = marked.has(index) ? cache : undefined;
    if (m.role === "assistant") {
      const out: Record<string, unknown> = {
        role: "assistant",
        content: m.content
          ? textWithCache(m.content, marker)
          : (m.content ?? ""),
      };
      if (m.tool_calls && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map((tc, position) => {
          const extra = extraContentFor(tc, position, passback);
          return {
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
            ...(extra ? { extra_content: extra } : {}),
          };
        });
      }
      Object.assign(out, reasoningFields(m, passback));
      return out;
    }
    if (m.role === "tool") {
      // A tool result stays a plain string unless it carries the cache
      // breakpoint; markers are only sent when the consumer turned on
      // `promptCache` for a provider that accepts them.
      return {
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: m.content ? textWithCache(m.content, marker) : (m.content ?? ""),
      };
    }
    if (m.role === "user" && m.images && m.images.length > 0) {
      const parts: Array<Record<string, unknown>> = [
        ...(m.content ? [{ type: "text", text: m.content }] : []),
        ...m.images.map((image) => ({
          type: "image_url",
          image_url: { url: image.url },
        })),
      ];
      if (marker && parts.length > 0) {
        parts[parts.length - 1] = {
          ...parts[parts.length - 1]!,
          cache_control: marker,
        };
      }
      return { role: "user", content: parts };
    }
    return {
      role: m.role,
      content: textWithCache(m.content ?? "", marker),
    };
  });
}

export class OpenAICompatibleClient implements LLMClient {
  readonly model: string;
  readonly reasoningPassback: ReasoningPassback;
  readonly supportsToolChoice: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly streamRetries: number;
  private readonly streamIdleMs: number;

  constructor(private readonly opts: OpenAICompatibleOptions) {
    this.model = opts.model;
    // Gemini's own endpoint owes its tool calls' signatures back: on by default there.
    this.reasoningPassback = opts.reasoningPassback ?? (isGeminiBaseUrl(opts.baseUrl) ? "gemini" : false);
    this.supportsToolChoice = opts.supportsToolChoice ?? true;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? 3;
    this.streamRetries = opts.streamRetries ?? 2;
    this.streamIdleMs = opts.streamIdleMs ?? 120_000;
  }

  async complete(
    req: LLMRequest,
    opts: { signal?: AbortSignal } = {},
  ): Promise<LLMResponse> {
    return this.stream(req, () => undefined, opts);
  }

  async stream(
    req: LLMRequest,
    onDelta: (delta: string) => void,
    callOpts: {
      signal?: AbortSignal;
      onReasoning?: (delta: string) => void;
    } = {},
  ): Promise<LLMResponse> {
    const started = Date.now();

    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: toWireMessages(
        req.messages,
        this.opts.promptCache,
        req.cacheBreakpoints,
        this.reasoningPassback,
      ),
      stream: true,
      stream_options: { include_usage: true },
    };
    // OpenRouter bills per request and can report the real cost in the usage
    // block; ask for it so accounting needs no price table.
    if (this.opts.includeUsageCost) body.usage = { include: true };
    // A deferred tool is sent only once the run has loaded it; the flags are the engine's, not the API's.
    const tools = (req.tools ?? [])
      .filter((tool) => !tool.deferLoading || tool.loaded)
      .map((tool) => ({ type: tool.type, function: tool.function }));
    if (tools.length > 0) body.tools = tools;
    if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
    if (req.responseFormat) {
      body.response_format =
        req.responseFormat.type === "json_object"
          ? { type: "json_object" }
          : {
              type: "json_schema",
              json_schema: {
                name: req.responseFormat.name,
                schema: req.responseFormat.schema,
                strict: req.responseFormat.strict ?? true,
                ...(req.responseFormat.description
                  ? { description: req.responseFormat.description }
                  : {}),
              },
            };
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    const reasoningEffort =
      req.reasoningEffort ?? this.opts.reasoningEffort;
    if (reasoningEffort !== undefined) {
      const format =
        this.opts.reasoningFormat ??
        (/openrouter\.ai/i.test(this.opts.baseUrl) ? "openrouter" : "openai");
      if (format === "openrouter") body.reasoning = { effort: reasoningEffort };
      else body.reasoning_effort = reasoningEffort;
    }

    // A stream that dies mid-flight is the same call made again; the caller's
    // own abort, and an error from establishing the call, are never retried here.
    for (let streamAttempt = 0; ; streamAttempt++) {
      try {
        return await this.streamOnce(body, started, onDelta, callOpts);
      } catch (err) {
        if (!(err instanceof StreamDroppedError) || callOpts.signal?.aborted || streamAttempt >= this.streamRetries) throw err;
        await sleep((this.opts.retryBaseDelayMs ?? 1000) * 2 ** streamAttempt + Math.random() * 250);
      }
    }
  }

  /** One call: established (with its own retries), then streamed to the end; a mid-flight death is a StreamDroppedError. */
  private async streamOnce(
    body: Record<string, unknown>,
    started: number,
    onDelta: (delta: string) => void,
    callOpts: { signal?: AbortSignal; onReasoning?: (delta: string) => void },
  ): Promise<LLMResponse> {
    // This attempt's own abort: the caller's, or this client's when the stream goes silent.
    const attempt = new AbortController();
    const forward = () => attempt.abort(callOpts.signal?.reason);
    if (callOpts.signal?.aborted) forward();
    else callOpts.signal?.addEventListener("abort", forward, { once: true });
    try {
      return await this.establishAndConsume(body, started, onDelta, { ...callOpts, signal: attempt.signal }, attempt);
    } finally {
      callOpts.signal?.removeEventListener("abort", forward);
    }
  }

  private async establishAndConsume(
    body: Record<string, unknown>,
    started: number,
    onDelta: (delta: string) => void,
    callOpts: { signal?: AbortSignal; onReasoning?: (delta: string) => void },
    attempt: AbortController,
  ): Promise<LLMResponse> {
    // --- establish the call (this part is retried) --------------------------
    let res: Response | undefined;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        const delay =
          (this.opts.retryBaseDelayMs ?? 1000) * 2 ** (attempt - 1) +
          Math.random() * 250;
        await sleep(delay);
      }
      try {
        const candidate = await this.fetchImpl(
          `${this.opts.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${this.opts.apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal: callOpts.signal,
          },
        );
        if (candidate.ok) {
          res = candidate;
          break;
        }
        const excerpt = (await candidate.text()).slice(0, 400);
        const retryable = candidate.status === 429 || candidate.status >= 500;
        if (!retryable) throw new LLMApiError(candidate.status, excerpt);
        lastError = new LLMApiError(candidate.status, excerpt);
      } catch (err) {
        if (
          err instanceof LLMApiError &&
          err.status !== 429 &&
          err.status < 500
        )
          throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (!res) throw lastError ?? new Error("LLM request failed after retries");
    if (!res.body) throw new Error("LLM response has no body to stream");

    // --- consume the SSE stream (a mid-flight death is made again by stream()) -
    const state: StreamState = {
      text: "",
      reasoning: "",
      toolCalls: new Map(),
      lastIndex: 0,
      ...(this.reasoningPassback === "openrouter"
        ? { reasoningDetails: [] }
        : {}),
    };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return; // comments/keep-alives skipped
      const payload = trimmed.slice(5).trim();
      if (payload === "" || payload === "[DONE]") return;
      let chunk: ChatChunk;
      try {
        chunk = JSON.parse(payload) as ChatChunk;
      } catch {
        return; // tolerate a malformed fragment rather than killing the turn
      }
      this.applyChunk(chunk, state, onDelta, callOpts.onReasoning);
    };

    // Each read is bounded: a stream silent for streamIdleMs is cut here and counted as dropped.
    const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          attempt.abort(new Error(`no data for ${this.streamIdleMs} ms`));
          reject(new StreamDroppedError(new Error(`no data for ${this.streamIdleMs} ms`)));
        }, this.streamIdleMs);
      });
      try {
        return await Promise.race([reader.read(), idle]);
      } catch (err) {
        if (err instanceof StreamDroppedError) throw err;
        // The caller's abort stays an abort; anything else that ends the read is a dropped stream.
        if (callOpts.signal?.aborted && !(attempt.signal.reason instanceof Error && /no data for/.test(attempt.signal.reason.message))) throw err;
        throw new StreamDroppedError(err);
      } finally {
        clearTimeout(timer);
      }
    };
    for (;;) {
      const { done, value } = await read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer !== "") handleLine(buffer); // last line without trailing newline

    return this.finishResponse(state, started);
  }

  private applyChunk(
    chunk: ChatChunk,
    state: StreamState,
    onDelta: (delta: string) => void,
    onReasoning?: (delta: string) => void,
  ): void {
    if (chunk.model) state.model = chunk.model;
    const provider =
      typeof chunk.provider === "string"
        ? chunk.provider
        : chunk.provider?.name;
    if (provider) state.provider = provider;
    const choice = chunk.choices?.[0];
    if (choice) {
      const delta = choice.delta ?? {};
      const reasoning =
        normalizeContent(delta.reasoning ?? delta.reasoning_content) ||
        (delta.reasoning_details ?? [])
          .filter((detail) =>
            ["reasoning.text", "reasoning.summary"].includes(detail.type ?? ""),
          )
          .map((detail) => detail.summary ?? detail.text ?? "")
          .join("");
      if (reasoning) {
        state.reasoning += reasoning;
        onReasoning?.(reasoning);
      }
      if (state.reasoningDetails && delta.reasoning_details?.length)
        mergeReasoningDetails(state.reasoningDetails, delta.reasoning_details);
      const piece = normalizeContent(delta.content);
      if (piece !== "") {
        state.text += piece;
        onDelta(piece);
      }
      for (const tc of delta.tool_calls ?? []) {
        // Tool arguments arrive FRAGMENTED across deltas — accumulate by index.
        // A provider that sends no index (Gemini) sends each call whole: a new
        // id is a new call, never more of the last one.
        const index = tc.index ?? unindexedSlot(state, tc.id);
        state.lastIndex = index;
        const entry = state.toolCalls.get(index) ?? {
          id: "",
          name: "",
          arguments: "",
        };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name = tc.function.name;
        if (tc.function?.arguments) entry.arguments += tc.function.arguments;
        if (tc.extra_content) entry.extraContent = tc.extra_content;
        state.toolCalls.set(index, entry);
      }
      if (choice.finish_reason) state.finishReason = choice.finish_reason;
    }
    if (chunk.usage) state.usage = chunk.usage;
  }

  private finishResponse(state: StreamState, started: number): LLMResponse {
    const toolCalls: LLMToolCall[] = [...state.toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, tc]) => ({
        id:
          tc.id !== ""
            ? tc.id
            : `call_${index}_${Math.random().toString(36).slice(2, 8)}`,
        name: tc.name,
        arguments: tc.arguments === "" ? "{}" : tc.arguments,
        ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
      }))
      .filter((tc) => tc.name !== "");

    const promptTokens = state.usage?.prompt_tokens ?? 0;
    // Tokens in the total beyond prompt and completion are output the provider
    // left out of completion_tokens: Gemini's thinking, billed as output. Most
    // providers report a total equal to the sum, so this is zero for them.
    const unreported = Math.max(
      0,
      (state.usage?.total_tokens ?? 0) -
        promptTokens -
        (state.usage?.completion_tokens ?? 0),
    );
    const completionTokens = (state.usage?.completion_tokens ?? 0) + unreported;
    const cachedTokens = state.usage?.prompt_tokens_details?.cached_tokens;
    const usage: LLMUsage = {
      promptTokens,
      completionTokens,
      totalTokens: state.usage?.total_tokens ?? promptTokens + completionTokens,
    };
    const reportedReasoning =
      state.usage?.completion_tokens_details?.reasoning_tokens;
    if (reportedReasoning !== undefined || unreported > 0)
      usage.reasoningTokens = (reportedReasoning ?? 0) + unreported;
    if (cachedTokens !== undefined && cachedTokens > 0)
      usage.cachedTokens = cachedTokens;
    // Provider-reported cost (OpenRouter with usage.include) is the truth when
    // present; otherwise compute it, billing the cached input share at the
    // cache-read rate — prompt-cache reads are ~25x cheaper on deepseek.
    const reportedCost = state.usage?.cost;
    if (typeof reportedCost === "number") {
      usage.costUsd = reportedCost;
    } else if (
      this.opts.priceInPerMTok !== undefined &&
      this.opts.priceOutPerMTok !== undefined
    ) {
      const cached = Math.min(cachedTokens ?? 0, promptTokens);
      const uncached = promptTokens - cached;
      const cacheReadPrice =
        this.opts.priceCacheReadPerMTok ?? this.opts.priceInPerMTok;
      usage.costUsd =
        (uncached / 1_000_000) * this.opts.priceInPerMTok +
        (cached / 1_000_000) * cacheReadPrice +
        (completionTokens / 1_000_000) * this.opts.priceOutPerMTok;
    }

    return {
      text: state.text,
      ...(state.reasoning ? { reasoning: state.reasoning } : {}),
      ...(state.reasoningDetails?.length
        ? { reasoningDetails: state.reasoningDetails }
        : {}),
      toolCalls,
      usage,
      model: state.model ?? this.opts.model,
      ...(state.provider ? { provider: state.provider } : {}),
      finishReason: state.finishReason,
      latencyMs: Date.now() - started,
    };
  }
}
