/**
 * The OpenAI Responses API wire, as pure functions: the engine's messages as
 * input items, the request body, and the streamed events folded back into the
 * engine's response. The client (openai-responses.ts) only sends and reads.
 *
 * Reasoning: a model that thinks returns `reasoning` items, each with a
 * summary (shown as the turn's reasoning text) and, with `store: false`, its
 * thinking encrypted. The items ride on the assistant message's
 * `reasoningDetails`, wrapped with the model that made them, and are replayed
 * verbatim before that turn's message and tool calls, so the model keeps its
 * thinking across a tool loop without the provider storing anything. Another
 * model's items are never sent: their encryption is not its own.
 */
import type { LLMMessage, LLMRequest, LLMResponse, LLMToolCall, LLMUsage, ReasoningEffort } from "./types.js";

/** A reasoning item as the engine carries it: the provider's item, and the model that made it. */
export interface CarriedReasoning {
  kind: "responses-reasoning";
  model: string;
  item: Record<string, unknown>;
}

const isCarried = (detail: unknown): detail is CarriedReasoning =>
  !!detail && typeof detail === "object" && (detail as { kind?: unknown }).kind === "responses-reasoning";

/** The engine's messages as Responses input items, replaying `model`'s own reasoning items. */
export function toInput(messages: LLMMessage[], model: string, passback: boolean): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      input.push({ role: "system", content: m.content ?? "" });
    } else if (m.role === "user") {
      input.push(
        m.images?.length
          ? {
              role: "user",
              content: [
                ...(m.content ? [{ type: "input_text", text: m.content }] : []),
                ...m.images.map((image) => ({ type: "input_image", image_url: image.url })),
              ],
            }
          : { role: "user", content: m.content ?? "" },
      );
    } else if (m.role === "assistant") {
      if (passback) {
        for (const detail of m.reasoningDetails ?? []) {
          if (isCarried(detail) && detail.model === model) input.push(detail.item);
        }
      }
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const call of m.tool_calls ?? []) {
        input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
      }
    } else {
      input.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: m.content ?? "" });
    }
  }
  return input;
}

const MARK = { mode: "explicit" } as const;
/** Breakpoints a request may carry; Bedrock took five in one request, and the engine asks for two (plus a system prompt's parts). */
const MAX_MARKS = 4;

/**
 * The input with an explicit cache breakpoint at the end of each breakpoint message: a system or user message's
 * text (a system prompt in parts gets one per part), or a tool's output. An assistant turn cannot carry one, so a
 * breakpoint on it moves back to the nearest message before it that can. Items are found by their message: system
 * and user messages are one item each in order, a tool result its function_call_output.
 */
export function markBreakpoints(input: unknown[], messages: readonly LLMMessage[], breakpoints: readonly number[]): unknown[] {
  const out = input.map((item) => (item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item)) as Array<Record<string, unknown>>;
  // Which input item each message became.
  const itemOf = new Map<number, number>();
  let cursor = 0;
  messages.forEach((message, index) => {
    const isItem = (item: Record<string, unknown>) =>
      message.role === "tool" ? item.type === "function_call_output" && item.call_id === (message.tool_call_id ?? "") : item.role === message.role;
    for (let i = cursor; i < out.length; i++) {
      if (isItem(out[i]!)) {
        itemOf.set(index, i);
        cursor = i + 1;
        break;
      }
    }
  });
  const markable = (index: number) => messages[index] && messages[index]!.role !== "assistant" && itemOf.has(index) && !!messages[index]!.content;
  let marks = 0;
  const mark = (index: number) => {
    const at = itemOf.get(index)!;
    const item = out[at]!;
    const message = messages[index]!;
    const text = message.content ?? "";
    if (message.role === "tool") {
      out[at] = { ...item, output: [{ type: "input_text", text, prompt_cache_breakpoint: MARK }] };
      marks += 1;
      return;
    }
    const cuts = message.role === "system" ? [...new Set(message.cacheSplits ?? [])].filter((c) => c > 0 && c < text.length).sort((a, b) => a - b) : [];
    const pieces = [0, ...cuts].map((from, i) => text.slice(from, cuts[i] ?? text.length)).filter(Boolean);
    const images = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>).filter((part) => part.type !== "input_text") : [];
    out[at] = { ...item, content: [...pieces.map((piece) => ({ type: "input_text", text: piece, ...(marks++ < MAX_MARKS ? { prompt_cache_breakpoint: MARK } : {}) })), ...images] };
  };
  for (const breakpoint of [...new Set(breakpoints)].sort((a, b) => a - b)) {
    let index = breakpoint;
    while (index >= 0 && !markable(index)) index--;
    if (index >= 0 && marks < MAX_MARKS) mark(index);
  }
  return out;
}

/** The request body; every call streams, keeps nothing on the provider, and asks for reasoning summaries. */
export function requestBody(req: LLMRequest, opts: { model: string; reasoningEffort?: ReasoningEffort; passback: boolean; markCache?: boolean }): Record<string, unknown> {
  const input = toInput(req.messages, opts.model, opts.passback);
  const body: Record<string, unknown> = {
    model: opts.model,
    input: opts.markCache && req.cacheBreakpoints?.length ? markBreakpoints(input, req.messages, req.cacheBreakpoints) : input,
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  const effort = req.reasoningEffort ?? opts.reasoningEffort;
  body.reasoning = { ...(effort !== undefined ? { effort } : {}), summary: "auto" };
  // A deferred tool is sent only once the run has loaded it; the flags are the engine's, not the API's.
  const tools = (req.tools ?? [])
    .filter((tool) => !tool.deferLoading || tool.loaded)
    .map((tool) => ({ type: "function", name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters }));
  if (tools.length > 0) body.tools = tools;
  if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
  if (req.responseFormat) {
    body.text = {
      format:
        req.responseFormat.type === "json_object"
          ? { type: "json_object" }
          : {
              type: "json_schema",
              name: req.responseFormat.name,
              schema: req.responseFormat.schema,
              strict: req.responseFormat.strict ?? true,
              ...(req.responseFormat.description ? { description: req.responseFormat.description } : {}),
            },
    };
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_output_tokens = req.maxTokens;
  // `seed` has no Responses equivalent and is left out.
  return body;
}

export interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

export interface Prices {
  in?: number;
  out?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Usage and its cost: cache reads and writes at their own prices when set, else the input price. */
export function usageFrom(usage: ResponsesUsage | undefined, prices: Prices): LLMUsage {
  const promptTokens = usage?.input_tokens ?? 0;
  const completionTokens = usage?.output_tokens ?? 0;
  const cached = Math.min(usage?.input_tokens_details?.cached_tokens ?? 0, promptTokens);
  const written = Math.min(usage?.input_tokens_details?.cache_write_tokens ?? 0, promptTokens - cached);
  const out: LLMUsage = { promptTokens, completionTokens, totalTokens: usage?.total_tokens ?? promptTokens + completionTokens };
  const reasoning = usage?.output_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  if (cached > 0) out.cachedTokens = cached;
  if (prices.in !== undefined && prices.out !== undefined) {
    out.costUsd =
      ((promptTokens - cached - written) * prices.in +
        cached * (prices.cacheRead ?? prices.in) +
        written * (prices.cacheWrite ?? prices.in) +
        completionTokens * prices.out) /
      1_000_000;
  }
  return out;
}

/** What a stream has said so far. */
export interface StreamState {
  text: string;
  reasoning: string;
  reasoningItems: CarriedReasoning[];
  toolCalls: LLMToolCall[];
  usage?: ResponsesUsage;
  model?: string;
  incomplete?: string;
}

export const emptyState = (): StreamState => ({ text: "", reasoning: "", reasoningItems: [], toolCalls: [] });

interface StreamEvent {
  type?: string;
  delta?: string;
  item?: Record<string, unknown> & { type?: string; call_id?: string; name?: string; arguments?: string };
  response?: { model?: string; usage?: ResponsesUsage; incomplete_details?: { reason?: string } | null; error?: { message?: string } | null };
  message?: string;
}

/** Fold one streamed event into the state; a failed response throws. */
export function applyEvent(
  event: StreamEvent,
  state: StreamState,
  model: string,
  hooks: { onDelta: (delta: string) => void; onReasoning?: (delta: string) => void },
): void {
  switch (event.type) {
    case "response.output_text.delta":
      state.text += event.delta ?? "";
      hooks.onDelta(event.delta ?? "");
      break;
    case "response.reasoning_summary_part.added":
      // Summary parts read as paragraphs.
      if (state.reasoning !== "") {
        state.reasoning += "\n\n";
        hooks.onReasoning?.("\n\n");
      }
      break;
    case "response.reasoning_summary_text.delta":
      state.reasoning += event.delta ?? "";
      hooks.onReasoning?.(event.delta ?? "");
      break;
    case "response.output_item.done": {
      const item = event.item;
      if (item?.type === "reasoning") state.reasoningItems.push({ kind: "responses-reasoning", model, item });
      else if (item?.type === "function_call") {
        state.toolCalls.push({ id: item.call_id ?? "", name: item.name ?? "", arguments: item.arguments === "" || item.arguments === undefined ? "{}" : item.arguments });
      }
      break;
    }
    case "response.completed":
    case "response.incomplete":
      state.usage = event.response?.usage;
      if (event.response?.model) state.model = event.response.model;
      if (event.type === "response.incomplete") state.incomplete = event.response?.incomplete_details?.reason ?? "incomplete";
      break;
    case "response.failed":
      throw new Error(`the model's response failed: ${event.response?.error?.message ?? "no reason given"}`);
    case "error":
      throw new Error(`the model's stream reported an error: ${event.message ?? "no reason given"}`);
    default:
      break;
  }
}

/** The finished response as the engine reads it. */
export function finish(state: StreamState, opts: { model: string; prices: Prices; started: number }): LLMResponse {
  const finishReason = state.incomplete === "max_output_tokens" ? "length" : state.incomplete ? state.incomplete : state.toolCalls.length > 0 ? "tool_calls" : "stop";
  return {
    text: state.text,
    ...(state.reasoning ? { reasoning: state.reasoning } : {}),
    ...(state.reasoningItems.length ? { reasoningDetails: state.reasoningItems } : {}),
    toolCalls: state.toolCalls.filter((call) => call.name !== ""),
    usage: usageFrom(state.usage, opts.prices),
    model: state.model ?? opts.model,
    finishReason,
    latencyMs: Date.now() - opts.started,
  };
}
