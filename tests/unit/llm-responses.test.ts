/**
 * The Responses API client — mocked fetch stands in for the provider. The
 * frames follow what Amazon Ergo on Bedrock streamed on 2026-12-02: a
 * reasoning summary, two parallel function calls, then usage.
 */
import { describe, expect, it } from "vitest";
import { createLLMClient } from "../../src/llm/index.js";
import { OpenAIResponsesClient } from "../../src/llm/openai-responses.js";
import { markBreakpoints, requestBody, toInput, usageFrom } from "../../src/llm/responses-wire.js";
import type { LLMMessage } from "../../src/llm/types.js";

function sse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        const type = (event as { type: string }).type;
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const REASONING_ITEM = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan to call both tools." }], encrypted_content: "ENC" };

const TOOL_TURN = [
  { type: "response.created", response: {} },
  { type: "response.reasoning_summary_part.added" },
  { type: "response.reasoning_summary_text.delta", delta: "Plan to call " },
  { type: "response.reasoning_summary_text.delta", delta: "both tools." },
  { type: "response.output_item.done", item: REASONING_ITEM },
  { type: "response.function_call_arguments.delta", delta: '{"a":2' },
  { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "add", arguments: '{"a":2,"b":3}' } },
  { type: "response.output_item.done", item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "add", arguments: '{"a":4,"b":5}' } },
  {
    type: "response.completed",
    response: {
      model: "amazon.ergo-1.0",
      usage: { input_tokens: 1000, output_tokens: 145, total_tokens: 1145, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 }, output_tokens_details: { reasoning_tokens: 111 } },
    },
  },
];

const make = (fetchImpl: typeof fetch) =>
  new OpenAIResponsesClient({
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
    apiKey: "unused",
    model: "global.amazon.ergo-1.0",
    priceInPerMTok: 1,
    priceOutPerMTok: 3,
    priceCacheReadPerMTok: 0.03,
    priceCacheWritePerMTok: 1.25,
    reasoningEffort: "high",
    fetchImpl,
    retryBaseDelayMs: 1,
  });

describe("OpenAIResponsesClient", () => {
  it("streams the reasoning summary, collects parallel tool calls, and prices cache reads and writes", async () => {
    let url = "";
    let body: Record<string, unknown> = {};
    const reasoning: string[] = [];
    const r = await make(async (input, init) => {
      url = String(input);
      body = JSON.parse(String(init?.body));
      return sse(TOOL_TURN);
    }).stream(
      {
        messages: [{ role: "system", content: "Use tools." }, { role: "user", content: "add(2,3) and add(4,5)" }],
        tools: [
          { type: "function", function: { name: "add", description: "Add", parameters: { type: "object" } } },
          { type: "function", function: { name: "later", description: "Deferred", parameters: { type: "object" } }, deferLoading: true },
        ],
        toolChoice: "auto",
        maxTokens: 8192,
      },
      () => undefined,
      { onReasoning: (delta) => reasoning.push(delta) },
    );

    expect(url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses");
    expect(body).toMatchObject({
      model: "global.amazon.ergo-1.0",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high", summary: "auto" },
      tool_choice: "auto",
      max_output_tokens: 8192,
      tools: [{ type: "function", name: "add", description: "Add", parameters: { type: "object" } }],
      input: [{ role: "system", content: "Use tools." }, { role: "user", content: "add(2,3) and add(4,5)" }],
    });
    expect(reasoning.join("")).toBe("Plan to call both tools.");
    expect(r.reasoning).toBe("Plan to call both tools.");
    expect(r.toolCalls).toEqual([
      { id: "call_1", name: "add", arguments: '{"a":2,"b":3}' },
      { id: "call_2", name: "add", arguments: '{"a":4,"b":5}' },
    ]);
    expect(r.reasoningDetails).toEqual([{ kind: "responses-reasoning", model: "global.amazon.ergo-1.0", item: REASONING_ITEM }]);
    expect(r.finishReason).toBe("tool_calls");
    expect(r.model).toBe("amazon.ergo-1.0");
    expect(r.usage).toMatchObject({ promptTokens: 1000, completionTokens: 145, reasoningTokens: 111, cachedTokens: 600 });
    // 100 plain in at $1, 600 read at $0.03, 300 written at $1.25, 145 out at $3.
    expect(r.usage.costUsd).toBeCloseTo((100 * 1 + 600 * 0.03 + 300 * 1.25 + 145 * 3) / 1_000_000, 12);
  });

  it("streams the answer text and reads a capped response as length", async () => {
    const deltas: string[] = [];
    const r = await make(async () =>
      sse([
        { type: "response.output_text.delta", delta: "Hel" },
        { type: "response.output_text.delta", delta: "lo" },
        { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 5, output_tokens: 2 } } },
      ]),
    ).stream({ messages: [{ role: "user", content: "hi" }] }, (d) => deltas.push(d));
    expect(deltas.join("")).toBe("Hello");
    expect(r.text).toBe("Hello");
    expect(r.finishReason).toBe("length");
    expect(r.reasoningDetails).toBeUndefined();
  });

  it("throws on a failed response instead of returning an empty turn", async () => {
    await expect(
      make(async () => sse([{ type: "response.failed", response: { error: { message: "model overloaded" } } }])).complete({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/model overloaded/);
  });

  it("retries a 503 while establishing the call", async () => {
    let calls = 0;
    const r = await make(async () => (++calls === 1 ? new Response("busy", { status: 503 }) : sse([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: {} }]))).complete({
      messages: [{ role: "user", content: "hi" }],
    });
    expect(calls).toBe(2);
    expect(r.text).toBe("ok");
  });
});

describe("Responses input", () => {
  const history: LLMMessage[] = [
    { role: "user", content: "look", images: [{ id: "i1", mime: "image/png", url: "data:image/png;base64,AA" }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", name: "add", arguments: '{"a":2,"b":3}' }],
      reasoningDetails: [
        { kind: "responses-reasoning", model: "global.amazon.ergo-1.0", item: REASONING_ITEM },
        { kind: "responses-reasoning", model: "another-model", item: { type: "reasoning", id: "rs_other" } },
        { type: "thinking", thinking: "a Claude block", signature: "sig" },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "5" },
    { role: "assistant", content: "It is 5." },
  ];

  it("replays only this model's own reasoning items, before the turn's tool calls", () => {
    expect(toInput(history, "global.amazon.ergo-1.0", true)).toEqual([
      { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,AA" }] },
      REASONING_ITEM,
      { type: "function_call", call_id: "call_1", name: "add", arguments: '{"a":2,"b":3}' },
      { type: "function_call_output", call_id: "call_1", output: "5" },
      { role: "assistant", content: "It is 5." },
    ]);
  });

  it("replays nothing with passback off", () => {
    expect(toInput(history, "global.amazon.ergo-1.0", false)).not.toContainEqual(REASONING_ITEM);
  });
});

describe("Responses usage", () => {
  it("bills cache reads and writes at the input price when they have none of their own", () => {
    const usage = usageFrom({ input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 } }, { in: 2, out: 4 });
    expect(usage.costUsd).toBeCloseTo((100 * 2 + 10 * 4) / 1_000_000, 12);
  });
});

describe("createLLMClient's api", () => {
  it("builds a Responses client for api: responses, and the chat client otherwise", () => {
    const base = { baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1", apiKey: "k", model: "m" };
    expect(createLLMClient({ ...base, api: "responses" })).toBeInstanceOf(OpenAIResponsesClient);
    expect(createLLMClient({ ...base, api: "responses" }).reasoningPassback).toBe("responses");
    expect(createLLMClient(base)).not.toBeInstanceOf(OpenAIResponsesClient);
  });
});

describe("responses wire: explicit cache breakpoints (Bedrock)", () => {
  const messages: LLMMessage[] = [
    { role: "system", content: "shared\n\nthread", cacheSplits: [6] },
    { role: "user", content: "fix it" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
    { role: "tool", tool_call_id: "c1", content: "file text" },
    { role: "assistant", content: "", tool_calls: [{ id: "c2", name: "read_file", arguments: "{}" }] },
    { role: "user", content: "turn state" },
  ];
  const mark = { mode: "explicit" };

  it("marks each system part, and a tool's output, at the engine's breakpoints", () => {
    const input = markBreakpoints(toInput(messages, "m", false), messages, [0, 3]) as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({ role: "system", content: [{ type: "input_text", text: "shared", prompt_cache_breakpoint: mark }, { type: "input_text", text: "\n\nthread", prompt_cache_breakpoint: mark }] });
    const output = input.find((item) => item.type === "function_call_output");
    expect(output).toEqual({ type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "file text", prompt_cache_breakpoint: mark }] });
    // The turn block after it is untouched.
    expect(input.at(-1)).toEqual({ role: "user", content: "turn state" });
  });

  it("moves a breakpoint on an assistant turn back to the message before it", () => {
    const input = markBreakpoints(toInput(messages, "m", false), messages, [4]) as Array<Record<string, unknown>>;
    expect(input.find((item) => item.type === "function_call_output")).toMatchObject({ output: [{ prompt_cache_breakpoint: mark }] });
  });

  it("marks only when the client caches", () => {
    const req = { messages, cacheBreakpoints: [0, 3] };
    expect(JSON.stringify(requestBody(req, { model: "m", passback: false }))).not.toContain("prompt_cache_breakpoint");
    expect(JSON.stringify(requestBody(req, { model: "m", passback: false, markCache: true }))).toContain("prompt_cache_breakpoint");
  });
});

