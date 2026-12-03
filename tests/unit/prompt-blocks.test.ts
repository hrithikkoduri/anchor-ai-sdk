import { describe, expect, it } from "vitest";
import type {
  LLMClient,
  LLMRequest,
  LLMResponse,
} from "../../src/llm/types.js";
import { runAgent } from "../../src/engine/loop.js";
import { MemoryThreadStore } from "../../src/engine/thread.js";
import { createLedger } from "../../src/ledger/index.js";
import { defineTool } from "../../src/tools/types.js";
import type { Agent } from "../../src/agents/types.js";
import { userTurn } from "../../src/engine/types.js";

function response(
  text: string,
  toolCalls: LLMResponse["toolCalls"] = [],
): LLMResponse {
  return {
    text,
    toolCalls,
    usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
    model: "fake",
    latencyMs: 1,
  };
}

const probe = defineTool(
  {
    name: "probe",
    description: "look at the work",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  async () => ({ ok: true, content: "probe passed" }),
);

const agent: Agent = {
  name: "test",
  strategy: {
    name: "test",
    phases: [{ id: "act", goal: "do the work" }],
    systemPrompt: () => "STABLE SYSTEM",
  },
  tools: [probe],
};

describe("prompt blocks", () => {
  it("keeps the stable system prefix identical while the ledger moves", async () => {
    const seen: LLMRequest[] = [];
    let call = 0;
    const llm: LLMClient = {
      model: "fake",
      complete: async (request) => {
        seen.push(request);
        return response("done");
      },
      stream: async (request, onDelta) => {
        seen.push(request);
        call += 1;
        const result =
          call === 1
            ? response("", [
                { id: "c1", name: "probe", arguments: "{}" },
              ])
            : response("done");
        if (result.text) onDelta(result.text);
        return result;
      },
    };
    const ledger = createLedger({
      taskId: "t1",
      source: "Do the work",
      goal: "Do the work",
      requirements: [{ text: "Ship the change", required: true }],
    });

    await runAgent(
      userTurn("Do the work"),
      {
        llm,
        agent,
        ledger,
        thread: { store: new MemoryThreadStore(), id: "t1" },
      },
    );

    expect(seen).toHaveLength(2);
    const first = seen[0]!.messages;
    const second = seen[1]!.messages;
    expect(first[0]?.content).toContain("STABLE SYSTEM");
    expect(first[0]?.content).not.toContain("Runtime task state");
    expect(first[0]?.content).not.toContain("Ship the change");
    expect(second[0]).toEqual(first[0]);
    expect(first.at(-1)).toMatchObject({
      role: "user",
      content: "Do the work",
    });

    const firstTurn = first.findIndex((message) =>
      message.content?.includes("Runtime task state"),
    );
    const secondTurn = second.findIndex((message) =>
      message.content?.includes("Runtime task state"),
    );
    expect(firstTurn).toBeGreaterThan(0);
    expect(firstTurn).toBeLessThan(first.length - 1);
    expect(secondTurn).toBeGreaterThan(firstTurn);
    expect(first[firstTurn]?.content).toContain("Ship the change");
    expect(second[secondTurn]?.content).toContain("Ship the change");
  });

  it("sends an agent's turn context after the history, never in the system message or the saved thread", async () => {
    const seen: LLMRequest[] = [];
    const llm: LLMClient = {
      model: "fake",
      complete: async () => response("done"),
      stream: async (request, onDelta) => {
        seen.push(request);
        onDelta("done");
        return response("done");
      },
    };
    let minutes = 1;
    const observing: Agent = {
      ...agent,
      strategy: {
        ...agent.strategy,
        prepareContext: async () => "map: 2 changed files",
        systemPrompt: () => "STABLE SYSTEM",
        turnContext: ({ context }) => `Crew busy for ${minutes} min. ${context}`,
      },
    };
    const store = new MemoryThreadStore();
    await runAgent(userTurn("First ask"), { llm, agent: observing, thread: { store, id: "t2" } });
    minutes = 7;
    await runAgent(userTurn("Second ask"), { llm, agent: observing, thread: { store, id: "t2" } });

    const [first, second] = [seen[0]!.messages, seen[1]!.messages];
    expect(second[0]).toEqual(first[0]);
    expect(first[0]?.content).not.toContain("Crew busy");
    // Everything the first run sent before its turn context is the second run's prefix.
    const firstTurn = first.findIndex((m) => m.content?.includes("Crew busy for 1 min"));
    expect(firstTurn).toBe(first.length - 2);
    expect(first[firstTurn]?.content).toContain("map: 2 changed files");
    expect(second.slice(0, firstTurn)).toEqual(first.slice(0, firstTurn));
    // The first run's request is history now, right after the system message, with no turn context saved beside it.
    expect(second[1]).toEqual(first.at(-1));
    expect(second[2]).toMatchObject({ role: "assistant", content: "done" });
    expect(second.at(-2)?.content).toContain("Crew busy for 7 min");
    expect(second.at(-1)).toMatchObject({ role: "user", content: "Second ask" });
    expect(second.filter((m) => m.content?.includes("Crew busy"))).toHaveLength(1);
    const saved = await store.load("t2");
    expect(JSON.stringify(saved)).not.toContain("Crew busy");
  });

  it("sends a system prompt given in parts as one message, joined, with where each part ends", async () => {
    const seen: LLMRequest[] = [];
    const llm: LLMClient = {
      model: "fake",
      complete: async (request) => {
        seen.push(request);
        return response("done");
      },
      stream: async (request, onDelta) => {
        seen.push(request);
        onDelta("done");
        return response("done");
      },
    };
    const parted: Agent = { ...agent, strategy: { ...agent.strategy, systemPrompt: () => ["SHARED ", "THREAD", " ", "RUN"] } };
    await runAgent(userTurn("Do the work"), { llm, agent: parted, thread: { store: new MemoryThreadStore(), id: "t2" } });
    const system = seen[0]!.messages[0]!;
    expect(system.content?.startsWith("SHARED\n\nTHREAD\n\nRUN")).toBe(true);
    expect(system.cacheSplits).toEqual([6, 14]);
    expect(system.content!.slice(0, 6)).toBe("SHARED");
    expect(system.content!.slice(6, 14)).toBe("\n\nTHREAD");
  });
});

