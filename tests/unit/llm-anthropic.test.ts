import { describe, expect, it } from "vitest";
import {
  cacheControlFor,
  effortFor,
  tailCacheControlFor,
  fromWire,
  isAnthropicBaseUrl,
  toWire,
  toolChoiceFor,
  usageFrom,
} from "../../src/llm/anthropic-wire.js";
import { AnthropicClient } from "../../src/llm/anthropic.js";
import { createLLMClient } from "../../src/llm/index.js";
import type { LLMMessage } from "../../src/llm/types.js";

const thinking = { type: "thinking", thinking: "plan", signature: "sig" };

const loop: LLMMessage[] = [
  { role: "system", content: "stable prefix" },
  { role: "user", content: "fix it" },
  {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "a", name: "read_file", arguments: '{"path":"x"}' },
      { id: "b", name: "read_file", arguments: "not json" },
    ],
    reasoningDetails: [thinking],
  },
  { role: "tool", tool_call_id: "a", content: "first" },
  { role: "tool", tool_call_id: "b", content: "" },
  { role: "user", content: "turn state" },
];

describe("anthropic wire", () => {
  it("routes only Anthropic's own endpoint to the native client", () => {
    expect(isAnthropicBaseUrl("https://api.anthropic.com")).toBe(true);
    expect(isAnthropicBaseUrl("https://api.anthropic.com/v1/")).toBe(true);
    expect(isAnthropicBaseUrl("https://openrouter.ai/api/v1")).toBe(false);
    expect(createLLMClient({ baseUrl: "https://api.anthropic.com", apiKey: "k", model: "claude-opus-5-5" })).toBeInstanceOf(AnthropicClient);
    expect(createLLMClient({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "x" })).not.toBeInstanceOf(AnthropicClient);
  });

  it("hoists the system prompt, replays thinking, and joins parallel results with the turn block", () => {
    const { system, messages } = toWire(loop, [], undefined);
    expect(system).toEqual([{ type: "text", text: "stable prefix" }]);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[1]!.content).toEqual([
      thinking,
      { type: "tool_use", id: "a", name: "read_file", input: { path: "x" } },
      { type: "tool_use", id: "b", name: "read_file", input: {} },
    ]);
    expect(messages[2]!.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: "first" },
      { type: "tool_result", tool_use_id: "b", content: "(no output)" },
      { type: "text", text: "turn state" },
    ]);
  });

  it("puts cache_control on the system prompt and the newest tool result, never the turn block", () => {
    const cache = cacheControlFor({ ttl: "5m" });
    const { system, messages } = toWire(loop, [0, 4], cache);
    expect(system[0]).toMatchObject({ cache_control: { type: "ephemeral", ttl: "5m" } });
    const tail = messages[2]!.content as unknown as Array<Record<string, unknown>>;
    expect(tail[1]).toMatchObject({ tool_use_id: "b", cache_control: { type: "ephemeral", ttl: "5m" } });
    expect(tail[2]!.cache_control).toBeUndefined();
    expect(toWire(loop, [0, 4], undefined).system[0]!.cache_control).toBeUndefined();
  });

  it("a tail lifetime marks the conversation shorter than the system prompt, which keeps the longer one first", () => {
    const setting = { ttl: "1h" as const, tailTtl: "5m" as const };
    const { system, messages } = toWire(loop, [0, 4], cacheControlFor(setting), tailCacheControlFor(setting));
    expect(system[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const tail = messages[2]!.content as unknown as Array<Record<string, unknown>>;
    expect(tail[1]).toMatchObject({ cache_control: { type: "ephemeral", ttl: "5m" } });
    // Without one, the conversation's markers are the system prompt's.
    expect(tailCacheControlFor({ ttl: "1h" })).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(tailCacheControlFor(true)).toEqual({ type: "ephemeral" });
  });

  it("sends a system prompt in parts as one block per part, each marked, the text unchanged", () => {
    const cache = cacheControlFor({ ttl: "1h" });
    const text = "shared by every run\n\nthis thread\n\nthis run";
    const parts: LLMMessage[] = [{ role: "system", content: text, cacheSplits: [19, 32] }, ...loop.slice(1)];
    const { system, messages } = toWire(parts, [0, 4], cache);
    expect(system.map((block) => block.text).join("")).toBe(text);
    expect(system.map((block) => block.text)).toEqual(["shared by every run", "\n\nthis thread", "\n\nthis run"]);
    expect(system.every((block) => block.cache_control?.ttl === "1h")).toBe(true);
    // Four markers at most: three on the parts, one on the newest stable message.
    const tail = messages[2]!.content as unknown as Array<Record<string, unknown>>;
    expect(tail[1]).toMatchObject({ cache_control: { type: "ephemeral", ttl: "1h" } });
    const marked = system.filter((block) => block.cache_control).length + tail.filter((block) => block.cache_control).length;
    expect(marked).toBeLessThanOrEqual(4);
    // Unmarked, or with no splits, it is one block as before.
    expect(toWire(parts, [], undefined).system).toHaveLength(3);
    expect(toWire(loop, [0, 4], cache).system).toHaveLength(1);
  });

  it("maps effort and never forces a tool", () => {
    expect(effortFor("minimal")).toBe("low");
    expect(effortFor("xhigh")).toBe("xhigh");
    expect(effortFor(undefined)).toBeUndefined();
    expect(toolChoiceFor("required")).toBeUndefined();
    expect(toolChoiceFor("none")).toEqual({ type: "none" });
  });

  it("counts cache reads and writes into the prompt and prices them", () => {
    const usage = usageFrom(
      { input_tokens: 1_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 9_000, output_tokens: 2_000 } as never,
      { in: 4, out: 20, cacheRead: 0.2 },
    );
    expect(usage).toMatchObject({ promptTokens: 100_000, cachedTokens: 90_000, completionTokens: 2_000 });
    // 1k*4 + 90k*0.2 + 9k*4*1.25 + 2k*20, per million
    expect(usage.costUsd).toBeCloseTo((4_000 + 18_000 + 45_000 + 40_000) / 1_000_000, 9);
  });

  const haiku = { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { above: 100_000, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } };

  it("takes a long-context tier above its threshold, cache reads and writes counted into the prompt", () => {
    const small = usageFrom({ input_tokens: 50_000, output_tokens: 0 } as never, haiku);
    const edge = usageFrom({ input_tokens: 10_000, cache_read_input_tokens: 90_000, output_tokens: 0 } as never, haiku);
    const large = usageFrom({ input_tokens: 691, cache_read_input_tokens: 135_633, output_tokens: 684 } as never, haiku);
    expect(small.costUsd).toBeCloseTo((50_000 * 0.1) / 1_000_000, 12);
    expect(edge.costUsd).toBeCloseTo((10_000 * 0.1 + 90_000 * 0.01) / 1_000_000, 12);
    // 691 × 0.50 + 135,633 × 0.05 + 684 × 2.50
    expect(large.costUsd).toBeCloseTo(0.00883715, 12);
  });

  it("prices a five-minute cache write at the caller's rate", () => {
    const usage = usageFrom({ input_tokens: 0, cache_creation_input_tokens: 120_000, output_tokens: 0 } as never, haiku);
    expect(usage.costUsd).toBeCloseTo((120_000 * 0.625) / 1_000_000, 12);
  });

  it("prices a call at the flat options createLLMClient was given, long-context tier included", async () => {
    const client = createLLMClient({
      baseUrl: "https://api.anthropic.com",
      apiKey: "k",
      model: "claude-haiku-5-5",
      priceInPerMTok: 0.1,
      priceOutPerMTok: 0.5,
      priceCacheReadPerMTok: 0.01,
      priceCacheWritePerMTok: 0.125,
      priceLongContext: { abovePromptTokens: 100_000, inPerMTok: 0.5, outPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.625 },
    });
    const message = {
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 691, cache_read_input_tokens: 135_633, output_tokens: 684 },
    };
    // The wire is stubbed: one stream that yields nothing and ends with `message`.
    (client as unknown as { client: unknown }).client = {
      beta: { messages: { stream: () => ({ async *[Symbol.asyncIterator]() {}, finalMessage: async () => message }) } },
    };
    const response = await client.complete({ messages: [{ role: "user", content: "hi" }] });
    expect(response.usage.costUsd).toBeCloseTo(0.00883715, 12);
  });

  it("leaves a call unpriced when the caller gave no price", () => {
    expect(usageFrom({ input_tokens: 1_000, output_tokens: 1_000 } as never, undefined).costUsd).toBeUndefined();
  });

  it("reads text, thinking to replay, and tool calls off a response", () => {
    const parsed = fromWire({
      content: [thinking, { type: "text", text: "Reading it." }, { type: "tool_use", id: "t", name: "bash", input: { command: "ls" } }],
      stop_reason: "tool_use",
    } as never);
    expect(parsed).toMatchObject({
      text: "Reading it.",
      reasoning: "plan",
      reasoningDetails: [thinking],
      toolCalls: [{ id: "t", name: "bash", arguments: '{"command":"ls"}' }],
      finishReason: "tool_use",
    });
  });
});
