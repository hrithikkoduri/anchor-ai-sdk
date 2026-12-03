/** Deferred tools and tool_search: what the model is sent, what loads, what survives a resume. */
import { describe, expect, it } from "vitest";
import { runAgent } from "../../src/engine/loop.js";
import type { AgentStrategy } from "../../src/engine/strategy.js";
import { userTurn } from "../../src/engine/types.js";
import { keywordToolSearch, loadedInHistory, TOOL_SEARCH } from "../../src/engine/tool-search.js";
import { toWire, toWireTools } from "../../src/llm/anthropic-wire.js";
import { OpenAICompatibleClient } from "../../src/llm/openai-compatible.js";
import type { LLMRequest } from "../../src/llm/types.js";
import { defineTool, type Tool } from "../../src/tools/types.js";
import { call, scripted } from "../helpers/scripted.js";

const strategy: AgentStrategy = {
  name: "test",
  phases: [{ id: "work", goal: "do the work" }],
  systemPrompt: () => "You are a test agent.",
};

const ran: string[] = [];
const tool = (name: string, description: string): Tool =>
  defineTool({ name, description, parameters: { type: "object", properties: {} } }, async () => {
    ran.push(name);
    return { ok: true, content: `${name} ran` };
  });

const core = tool("read_file", "Read a file.");
const deferred = [
  tool("write_report", "Write the report the person reads at the end of a task."),
  tool("app", "Drive the running app in a browser: open pages, click, type, record a journey."),
  tool("web_search", "Search the web for docs, packages and fixes for an error."),
];
const names = (request: LLMRequest | undefined) =>
  (request?.tools ?? []).map((item) => `${item.function.name}${item.deferLoading ? (item.loaded ? "+" : "-") : ""}`);

describe("keywordToolSearch", () => {
  it("ranks by name first, then description", () => {
    const defs = deferred.map((item) => item.definition);
    expect(keywordToolSearch("open the app and click signup", defs, 3)[0]).toBe("app");
    expect(keywordToolSearch("report", defs, 3)).toEqual(["write_report"]);
    expect(keywordToolSearch("nothing relevant here zzz", defs, 3)).toEqual([]);
    // Filler words match nothing: "the" is in every description.
    expect(keywordToolSearch("does the", defs, 3)).toEqual([]);
  });
});

describe("deferred tools in a run", () => {
  it("sends the core and tool_search, loads on search, and keeps the list in a fixed order", async () => {
    ran.length = 0;
    const llm = scripted([call(TOOL_SEARCH, { query: "drive the app in a browser", limit: 1 }), call("app"), { text: "done" }]);
    await runAgent(userTurn("check the page"), { llm, strategy, tools: [core], deferredTools: deferred, intrinsics: { finish: false } });
    expect(names(llm.seen[0])).toEqual(["read_file", TOOL_SEARCH, "write_report-", "app-", "web_search-"]);
    expect(names(llm.seen[1])).toEqual(["read_file", TOOL_SEARCH, "write_report-", "app+", "web_search-"]);
    expect(ran).toEqual(["app"]);
    // The search result carries the references Anthropic expands.
    const result = llm.seen[1]?.messages.find((message) => message.role === "tool");
    expect(result?.toolReferences).toEqual(["app"]);
    expect(llm.seen[0]?.tools?.find((item) => item.function.name === TOOL_SEARCH)?.function.description).toContain("- web_search: Search the web");
  });

  it("loads a deferred tool called without a search instead of refusing it", async () => {
    ran.length = 0;
    const llm = scripted([call("web_search"), { text: "done" }]);
    await runAgent(userTurn("look it up"), { llm, strategy, tools: [core], deferredTools: deferred, intrinsics: { finish: false } });
    expect(ran).toEqual(["web_search"]);
    expect(names(llm.seen[1])).toContain("web_search+");
  });

  it("uses the host's ranking, and falls back to keywords when it throws", async () => {
    const hosted = scripted([call(TOOL_SEARCH, { query: "anything" }), { text: "done" }]);
    await runAgent(userTurn("go"), { llm: hosted, strategy, tools: [core], deferredTools: deferred, toolSearch: () => ["web_search", "not_a_tool"], intrinsics: { finish: false } });
    expect(hosted.seen[1]?.messages.find((message) => message.role === "tool")?.toolReferences).toEqual(["web_search"]);

    const failing = scripted([call(TOOL_SEARCH, { query: "report" }), { text: "done" }]);
    await runAgent(userTurn("go"), { llm: failing, strategy, tools: [core], deferredTools: deferred, toolSearch: () => { throw new Error("down"); }, intrinsics: { finish: false } });
    expect(failing.seen[1]?.messages.find((message) => message.role === "tool")?.toolReferences).toEqual(["write_report"]);
  });

  it("adds nothing when there are no deferred tools", async () => {
    const llm = scripted([{ text: "done" }]);
    await runAgent(userTurn("go"), { llm, strategy, tools: [core], intrinsics: { finish: false } });
    expect(names(llm.seen[0])).toEqual(["read_file"]);
  });

  it("knows what a resumed conversation had loaded", () => {
    const loaded = loadedInHistory(
      [
        { role: "tool", tool_call_id: "a", content: "Loaded app", toolReferences: ["app"] },
        { role: "assistant", content: null, tool_calls: [{ id: "b", name: "web_search", arguments: "{}" }] },
        { role: "assistant", content: null, tool_calls: [{ id: "c", name: "read_file", arguments: "{}" }] },
      ],
      new Set(["app", "web_search", "write_report"]),
    );
    expect([...loaded].sort()).toEqual(["app", "web_search"]);
  });
});

describe("the wire", () => {
  const tools: LLMRequest["tools"] = [
    { type: "function", function: { name: "read_file", description: "r", parameters: {} } },
    { type: "function", function: { name: "app", description: "a", parameters: {} }, deferLoading: true, loaded: true },
    { type: "function", function: { name: "web_search", description: "w", parameters: {} }, deferLoading: true, loaded: false },
  ];

  it("Anthropic: every deferred tool goes with defer_loading, and a search result carries tool_reference blocks", () => {
    const messages = [
      { role: "user" as const, content: "go" },
      { role: "assistant" as const, content: null, tool_calls: [{ id: "t1", name: TOOL_SEARCH, arguments: "{}" }] },
      { role: "tool" as const, tool_call_id: "t1", content: "Loaded app", toolReferences: ["app"] },
    ];
    expect(toWireTools(tools, messages)?.map((item) => [item.name, item.defer_loading ?? false])).toEqual([
      ["read_file", false],
      ["app", true],
      ["web_search", true],
    ]);
    const wire = toWire(messages, [], undefined).messages;
    expect(wire.at(-1)?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "t1",
        // References only: the API refuses a tool_result that mixes them with text.
        content: [{ type: "tool_reference", tool_name: "app" }],
      },
    ]);
  });

  it("Anthropic: a loaded tool whose reference was compacted away goes as an ordinary tool", () => {
    expect(toWireTools(tools, [{ role: "user", content: "summary" }])?.find((item) => item.name === "app")?.defer_loading).toBeUndefined();
  });

  it("Anthropic: a deferred tool the model called by name without a search stays deferred, so the tool list (and the cache behind it) holds", () => {
    const messages = [
      { role: "user" as const, content: "go" },
      { role: "assistant" as const, content: null, tool_calls: [{ id: "t1", name: "app", arguments: "{}" }] },
      { role: "tool" as const, tool_call_id: "t1", content: "ok" },
    ];
    expect(toWireTools(tools, messages)?.find((item) => item.name === "app")?.defer_loading).toBe(true);
  });

  it("OpenAI-compatible: sends loaded deferred tools only, without the engine's flags", async () => {
    let body: Record<string, unknown> = {};
    const client = new OpenAICompatibleClient({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      retryBaseDelayMs: 1,
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    await client.complete({ messages: [{ role: "user", content: "go" }], tools });
    expect(body.tools).toEqual([
      { type: "function", function: { name: "read_file", description: "r", parameters: {} } },
      { type: "function", function: { name: "app", description: "a", parameters: {} } },
    ]);
  });
});

describe("a deferred name the run claims for its own tool", () => {
  it("sends the run's tool as core and never loads the deferred one over it", async () => {
    ran.length = 0;
    const own = tool("web_search", "The run's own web search.");
    const llm = scripted([call("web_search"), { text: "done" }]);
    await runAgent(userTurn("go"), { llm, strategy, tools: [core, own], deferredTools: deferred, intrinsics: { finish: false } });
    expect(names(llm.seen[0])).toEqual(["read_file", "web_search", TOOL_SEARCH, "write_report-", "app-"]);
  });
});
