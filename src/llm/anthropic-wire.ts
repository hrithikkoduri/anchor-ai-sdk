/**
 * Pure mapping between the engine's messages and Anthropic's Messages API, and
 * what a call costs. No I/O: the client (anthropic.ts) sends what this builds.
 *
 * The engine speaks one message per turn with OpenAI-shaped tool calls; the
 * Messages API wants a top-level system prompt, content blocks, tool_use /
 * tool_result blocks, and the model's thinking blocks replayed unchanged.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type {
  ImageAttachment,
  LLMMessage,
  LLMRequest,
  LLMToolCall,
  LLMUsage,
  PromptCacheSetting,
  ReasoningEffort,
} from "./types.js";

export type WireMessage = Anthropic.Beta.Messages.BetaMessageParam;
type WireBlock = Anthropic.Beta.Messages.BetaContentBlockParam;
type WireText = Anthropic.Beta.Messages.BetaTextBlockParam;
type WireCache = Anthropic.Beta.Messages.BetaCacheControlEphemeral;
type WireTool = Anthropic.Beta.Messages.BetaTool;
type WireResponse = Anthropic.Beta.Messages.BetaMessage;

/** Anthropic's base URL (with or without /v1) — the switch between this client and the OpenAI-compatible one. */
export const isAnthropicBaseUrl = (baseUrl: string): boolean =>
  /^https?:\/\/api\.anthropic\.com(\/v1)?\/?$/.test(baseUrl.trim());

/** The SDK wants the bare origin; the catalog wants /v1. */
export const anthropicOrigin = (baseUrl: string): string =>
  baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");

export function cacheControlFor(setting: PromptCacheSetting | undefined): WireCache | undefined {
  if (!setting) return undefined;
  return setting === true ? { type: "ephemeral" } : { type: "ephemeral", ...(setting.ttl ? { ttl: setting.ttl } : {}) };
}

/** The marker for the conversation's breakpoints: `tailTtl` when set, else the same as the system prompt's. */
export function tailCacheControlFor(setting: PromptCacheSetting | undefined): WireCache | undefined {
  if (!setting || setting === true || !setting.tailTtl) return cacheControlFor(setting);
  return { type: "ephemeral", ttl: setting.tailTtl };
}

/** The API's effort levels; `minimal` is the engine's, and the nearest is `low`. */
export function effortFor(effort: ReasoningEffort | undefined): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  if (!effort) return undefined;
  return effort === "minimal" ? "low" : effort;
}

function imageBlock(image: ImageAttachment): WireBlock {
  const data = /^data:([^;]+);base64,(.*)$/s.exec(image.url);
  return data
    ? { type: "image", source: { type: "base64", media_type: data[1] as ImageAttachment["mime"], data: data[2]! } }
    : { type: "image", source: { type: "url", url: image.url } };
}

function toolUseInput(call: LLMToolCall): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(call.arguments || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The thinking blocks a response carried, kept verbatim (signature included) so the next request can replay them. */
const isThinkingBlock = (block: unknown): block is WireBlock =>
  !!block && typeof block === "object" && ["thinking", "redacted_thinking"].includes(String((block as { type?: unknown }).type));

/**
 * Messages in, Messages API body parts out. The leading system messages become
 * the top-level system prompt; a later one rides as user text (the engine does
 * not move instructions mid-run, but a consumer could). Consecutive tool
 * results join one user message, as parallel results must. A breakpoint on
 * engine message i marks the last block that message produced.
 */
export function toWire(
  messages: LLMMessage[],
  breakpoints: readonly number[],
  cache: WireCache | undefined,
  /** The conversation's markers (a breakpoint past the system prompt); the system prompt's when absent. */
  tailCache: WireCache | undefined = cache,
): { system: WireText[]; messages: WireMessage[] } {
  const system: WireText[] = [];
  const out: WireMessage[] = [];
  const marks = new Map<number, { system: number } | { message: number; block: number }>();

  /** A system message's blocks other than its last: each marked with it, so a shared part is cached on its own. */
  const alsoMarked = new Map<number, number[]>();
  let index = 0;
  for (; index < messages.length && messages[index]!.role === "system"; index++) {
    const message = messages[index]!;
    const text = message.content ?? "";
    // In parts (cacheSplits), one block per part; the parts together are the text, unchanged.
    const cuts = [...new Set(message.cacheSplits ?? [])].filter((at) => at > 0 && at < text.length).sort((a, b) => a - b);
    const pieces = text ? [0, ...cuts].map((from, i) => text.slice(from, cuts[i] ?? text.length)).filter(Boolean) : [];
    const first = system.length;
    for (const piece of pieces) system.push({ type: "text", text: piece });
    if (pieces.length > 1) alsoMarked.set(index, Array.from({ length: pieces.length - 1 }, (_, i) => first + i));
    if (system.length > 0) marks.set(index, { system: system.length - 1 });
  }

  const push = (role: "user" | "assistant", blocks: WireBlock[], source: number) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) {
      (last.content as WireBlock[]).push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
    const message = out.length - 1;
    marks.set(source, { message, block: (out[message]!.content as WireBlock[]).length - 1 });
  };

  for (; index < messages.length; index++) {
    const m = messages[index]!;
    if (m.role === "assistant") {
      push(
        "assistant",
        [
          ...(m.reasoningDetails ?? []).filter(isThinkingBlock),
          ...(m.content ? [{ type: "text" as const, text: m.content }] : []),
          ...(m.tool_calls ?? []).map((call): WireBlock => ({ type: "tool_use", id: call.id, name: call.name, input: toolUseInput(call) })),
        ],
        index,
      );
    } else if (m.role === "tool") {
      // A tool_search result names what it loaded; the API expands each reference into that tool's definition.
      // The API refuses a result that mixes references with other content, so the result's text stays out.
      const content = m.toolReferences?.length
        ? m.toolReferences.map((name) => ({ type: "tool_reference" as const, tool_name: name }))
        : m.content || "(no output)";
      push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id ?? "", content }], index);
    } else {
      push(
        "user",
        [...(m.content ? [{ type: "text" as const, text: m.content }] : []), ...(m.images ?? []).map(imageBlock)],
        index,
      );
    }
  }

  if (cache) {
    // The API takes four markers: the breakpoints first, then a system message's earlier parts with what is left.
    const wanted = [...new Set(breakpoints)].slice(0, 4);
    const partMarks = wanted.flatMap((breakpoint) => alsoMarked.get(breakpoint) ?? []);
    for (const block of partMarks.slice(0, 4 - wanted.length)) system[block] = { ...system[block]!, cache_control: cache };
    for (const breakpoint of wanted) {
      const mark = marks.get(breakpoint);
      if (!mark) continue;
      if ("system" in mark) system[mark.system] = { ...system[mark.system]!, cache_control: cache };
      else {
        const blocks = out[mark.message]!.content as WireBlock[];
        blocks[mark.block] = { ...blocks[mark.block]!, cache_control: tailCache ?? cache } as WireBlock;
      }
    }
  }
  return { system, messages: out };
}

/**
 * The request's tools. A deferred tool goes with `defer_loading`, outside the
 * cached prefix, and loads through a `tool_reference` in the conversation.
 * One the model called by name without a search stays deferred too: the API
 * accepts that call in the history, and the tool list (which leads every
 * request, so a change there rewrites the whole cache) holds. One the run
 * loaded that the messages sent no longer show (compacted away) goes as an
 * ordinary tool, so the model keeps it.
 */
export const toWireTools = (tools: LLMRequest["tools"], messages: readonly LLMMessage[] = []): WireTool[] | undefined => {
  if (!tools?.length) return undefined;
  const referenced = new Set(messages.flatMap((message) => [...(message.toolReferences ?? []), ...(message.tool_calls ?? []).map((call) => call.name)]));
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters as WireTool["input_schema"],
    ...(tool.deferLoading && !(tool.loaded && !referenced.has(tool.function.name)) ? { defer_loading: true } : {}),
  }));
};

/** Forcing a tool is a 400 on the 5.x models; `required` becomes `auto` and the prompt carries the instruction. */
export function toolChoiceFor(choice: LLMRequest["toolChoice"]): Anthropic.Beta.Messages.BetaToolChoice | undefined {
  return choice === "none" ? { type: "none" } : undefined;
}

/** USD per million tokens. The Messages API reports no prices, so the list prices live here; explicit options win. */
export interface AnthropicPrice {
  in: number;
  out: number;
  cacheRead: number;
  /** A higher tier for prompts above `above` tokens (Haiku 5.5). */
  longContext?: { above: number; in: number; out: number; cacheRead: number };
}

const PRICES: Record<string, AnthropicPrice> = {
  "claude-fable-5-2": { in: 8, out: 40, cacheRead: 0.2 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  // Above 100K prompt tokens Haiku 5.5 is $0.50 / $2.50; its cache read there is taken at the usual 0.1x.
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01, longContext: { above: 100_000, in: 0.5, out: 2.5, cacheRead: 0.05 } },
};

export const anthropicPrice = (model: string): AnthropicPrice | undefined => PRICES[model];

/** Usage as the engine counts it: prompt = uncached + cache reads + cache writes, so a cache hit rate reads the same as everywhere else. */
export function usageFrom(usage: WireResponse["usage"], price: AnthropicPrice | undefined): LLMUsage {
  const uncached = usage.input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const prompt = uncached + read + write;
  const out: LLMUsage = {
    promptTokens: prompt,
    completionTokens: usage.output_tokens ?? 0,
    totalTokens: prompt + (usage.output_tokens ?? 0),
    ...(read > 0 ? { cachedTokens: read } : {}),
  };
  if (!price) return out;
  const tier = price.longContext && prompt > price.longContext.above ? price.longContext : price;
  // Writes: 1.25x input for the 5-minute TTL, 2x for one hour.
  const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m = write - write1h;
  out.costUsd =
    (uncached * tier.in + read * tier.cacheRead + write5m * tier.in * 1.25 + write1h * tier.in * 2 + out.completionTokens * tier.out) /
    1_000_000;
  return out;
}

/** The response as the engine reads it: text, the thinking to replay, tool calls in its shape. */
export function fromWire(message: WireResponse) {
  let text = "";
  let reasoning = "";
  const reasoningDetails: unknown[] = [];
  const toolCalls: LLMToolCall[] = [];
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
    else if (block.type === "thinking") {
      reasoning += block.thinking;
      reasoningDetails.push(block);
    } else if (block.type === "redacted_thinking") reasoningDetails.push(block);
    else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
  }
  return { text, reasoning, reasoningDetails, toolCalls, finishReason: message.stop_reason ?? undefined };
}
