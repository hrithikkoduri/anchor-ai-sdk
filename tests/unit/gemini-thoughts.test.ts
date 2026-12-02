/**
 * Gemini's thought summaries. The frames follow what gemini-4-hydrogen
 * streamed on 2026-12-02 with `include_thoughts`: the thought inside
 * `content`, closed mid-chunk, then the answer.
 */
import { describe, expect, it } from "vitest";
import { OpenAICompatibleClient } from "../../src/llm/openai-compatible.js";
import { ThoughtSplitter } from "../../src/llm/thought-split.js";

function split(pieces: string[]): { thought: string; text: string } {
  const s = new ThoughtSplitter();
  const out = { thought: "", text: "" };
  for (const p of [...pieces.map((piece) => s.push(piece)), s.flush()]) {
    out.thought += p.thought;
    out.text += p.text;
  }
  return out;
}

describe("ThoughtSplitter", () => {
  it("splits a leading thought from the answer", () => {
    expect(split(["<thought>**Plan**\n\nThink.", "</thought>The sky", " is blue."])).toEqual({ thought: "**Plan**\n\nThink.", text: "The sky is blue." });
  });

  it("holds back tags cut across pieces, at every cut", () => {
    const whole = "<thought>Weigh it.</thought>\n\nAnswer.";
    for (let i = 1; i < whole.length; i++)
      for (let j = i; j < whole.length; j++) expect(split([whole.slice(0, i), whole.slice(i, j), whole.slice(j)])).toEqual({ thought: "Weigh it.", text: "Answer." });
  });

  it("takes consecutive leading thoughts", () => {
    expect(split(["<thought>One.</thought>\n<thought>Two.</thought>Done"])).toEqual({ thought: "One.Two.", text: "Done" });
  });

  it("leaves content with no thought untouched, whitespace and all", () => {
    expect(split(["  hi", " there"])).toEqual({ thought: "", text: "  hi there" });
    expect(split(["<tho", "ughtful reply"])).toEqual({ thought: "", text: "<thoughtful reply" });
  });

  it("treats a tag inside the answer as answer", () => {
    expect(split(["Use ", "<thought>", " tags</thought>."])).toEqual({ thought: "", text: "Use <thought> tags</thought>." });
  });

  it("keeps an unclosed thought as thought", () => {
    expect(split(["<thought>cut off by the cap</th"])).toEqual({ thought: "cut off by the cap</th", text: "" });
  });
});

function sse(frames: unknown[]): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const content = (text: string) => ({ choices: [{ delta: { role: "assistant", content: text } }] });

describe("Gemini thoughts on the chat client", () => {
  const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";

  async function run(baseUrl: string, reasoningEffort?: "minimal" | "high") {
    let body: Record<string, unknown> = {};
    const deltas: string[] = [];
    const reasoning: string[] = [];
    const client = new OpenAICompatibleClient({
      baseUrl,
      apiKey: "k",
      model: "gemini-4-hydrogen",
      ...(reasoningEffort ? { reasoningEffort } : {}),
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return sse([
          content("<thought>**Assessing Primality**\n\nChecking divisors"),
          content(" up to 19.</thought>No"),
          content(", 391 = 17 × 23."),
          { choices: [{ delta: { role: "assistant" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 300 } },
        ]);
      },
    });
    const r = await client.stream({ messages: [{ role: "user", content: "Is 391 prime?" }] }, (d) => deltas.push(d), { onReasoning: (d) => reasoning.push(d) });
    return { body, deltas, reasoning, r };
  }

  it("asks for thoughts at the run's effort and streams them as reasoning", async () => {
    const { body, deltas, reasoning, r } = await run(GEMINI, "high");
    expect(body.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: "high" } } });
    expect(body.reasoning_effort).toBeUndefined();
    expect(reasoning.join("")).toBe("**Assessing Primality**\n\nChecking divisors up to 19.");
    expect(r.reasoning).toBe("**Assessing Primality**\n\nChecking divisors up to 19.");
    expect(deltas.join("")).toBe("No, 391 = 17 × 23.");
    expect(r.text).toBe("No, 391 = 17 × 23.");
    // Thinking stays billed as output.
    expect(r.usage.reasoningTokens).toBe(268);
  });

  it("asks for thoughts with no level when the run sets no effort", async () => {
    const { body } = await run(GEMINI);
    expect(body.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true } } });
  });

  it("keeps minimal on reasoning_effort, below Gemini's lowest thinking level", async () => {
    const { body, r } = await run(GEMINI, "minimal");
    expect(body.extra_body).toBeUndefined();
    expect(body.reasoning_effort).toBe("minimal");
    expect(r.text).toContain("<thought>");
  });

  it("changes nothing for another endpoint", async () => {
    const { body, r } = await run("https://api.example.test/v1", "high");
    expect(body.extra_body).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
    expect(r.reasoning).toBeUndefined();
  });
});
