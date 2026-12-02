import { describe, expect, it } from "vitest";
import { createLLMClient } from "../../src/llm/index.js";

describe("createLLMClient's fetchImpl", () => {
  it("sends an OpenAI-compatible client's requests through the given fetch", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ error: { message: "refused by the test" } }), { status: 400 });
    };
    const llm = createLLMClient({ baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1", apiKey: "unused", model: "m", fetchImpl });
    await expect(llm.complete({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/refused by the test/);
    expect(seen[0]).toEqual({ url: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions", auth: "Bearer unused" });
  });
});
