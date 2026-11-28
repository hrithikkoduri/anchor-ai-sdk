import { describe, expect, it } from "vitest";
import { renderMemoryIndex, type MemoryProvider, type MemorySave } from "../../src/memory/index.js";
import { createMemoryTools } from "../../src/tools/memory.js";

function provider(overrides: Partial<MemoryProvider> = {}): MemoryProvider & { saves: MemorySave[]; revisions: unknown[] } {
  const saves: MemorySave[] = [];
  const revisions: unknown[] = [];
  return {
    saves,
    revisions,
    scopes: () => [
      { name: "user", description: "the person themselves", keyed: false },
      { name: "repo", description: "a repository this run works on", keyed: true, keys: ["acme/app"] },
    ],
    index: async () => [],
    search: async () => [
      { id: "m1", scope: "repo", scopeKey: "acme/app", title: "Tests need Postgres", body: "Start the stack first.", status: "verified", pinned: false, evidence: "CI run 41" },
    ],
    save: async (memory) => {
      saves.push(memory);
      return { ok: true, id: "m2", title: memory.title, status: memory.evidence ? "verified" : "unverified" };
    },
    revise: async (id, change, why) => {
      revisions.push({ id, change, why });
      return { ok: true, id, title: "Tests need Postgres", status: "verified" };
    },
    retire: async (id) => ({ ok: false, reason: `The person pinned ${id}.` }),
    ...overrides,
  };
}

const run = (tool: ReturnType<typeof createMemoryTools>[number], input: Record<string, unknown>) => tool.run(input, {} as never);

describe("renderMemoryIndex", () => {
  it("is empty with nothing to show", () => {
    expect(renderMemoryIndex([])).toBe("");
  });

  it("gives standing preferences in full and the rest by title, with place and doubt", () => {
    const text = renderMemoryIndex([
      { id: "1", scope: "user", scopeKey: null, title: "Reply style", body: "End every reply with 'Aye'.", status: "verified", standing: true },
      { id: "2", scope: "robot", scopeKey: "g1", title: "Foot reward clips", body: "Hidden until searched.", status: "unverified", standing: false },
    ]);
    expect(text).toContain("- Reply style\n  End every reply with 'Aye'.");
    expect(text).toContain("- Foot reward clips (robot:g1, unverified)");
    expect(text).not.toContain("Hidden until searched.");
  });

  it("falls back to titles once standing preferences pass the budget", () => {
    const entries = Array.from({ length: 3 }, (_, i) => ({ id: String(i), scope: "user", scopeKey: null, title: `Pref ${i}`, body: "x".repeat(100), status: "verified" as const, standing: true }));
    const text = renderMemoryIndex(entries, { standingChars: 250 });
    expect(text.match(/x{100}/g)?.length).toBe(2);
    expect(text).toContain("- Pref 2 (user)");
  });
});

describe("createMemoryTools", () => {
  it("offers no tool without a provider", () => {
    expect(createMemoryTools()).toEqual([]);
  });

  it("offers the provider's scopes and keys, and past_threads only when the provider has it", () => {
    const [plain] = createMemoryTools({ provider: provider() });
    const schema = plain!.definition.parameters as { properties: { mode: { enum: string[] }; scope: { enum: string[] } } };
    expect(schema.properties.mode.enum).toEqual(["search", "save", "revise", "retire"]);
    expect(schema.properties.scope.enum).toEqual(["user", "repo"]);
    expect(plain!.definition.description).toContain("repo: a repository this run works on (scope_key: acme/app)");
    const [withPast] = createMemoryTools({ provider: provider({ pastThreads: async () => [{ id: "t1", text: "Thread: G1 jump" }] }) });
    expect((withPast!.definition.parameters as { properties: { mode: { enum: string[] } } }).properties.mode.enum).toContain("past_threads");
  });

  it("saves redacted words, drops a key for an unkeyed scope, and refuses a keyed scope without one", async () => {
    const memory = provider();
    const [tool] = createMemoryTools({ provider: memory, redact: (value) => value.replace("hunter2", "[secret]") });
    const saved = await run(tool!, { mode: "save", scope: "user", scope_key: "ignored", title: "Short answers", body: "No side notes; pw hunter2" });
    expect(saved).toMatchObject({ ok: true });
    expect(saved.content).toContain("unverified");
    expect(memory.saves).toEqual([{ scope: "user", scopeKey: null, title: "Short answers", body: "No side notes; pw [secret]", evidence: null }]);
    expect((await run(tool!, { mode: "save", scope: "repo", title: "t", body: "b" })).ok).toBe(false);
    expect((await run(tool!, { mode: "save", scope: "robot", title: "t", body: "b" })).ok).toBe(false);
  });

  it("searches, finds past threads, revises only what was given, and passes a provider's refusal through", async () => {
    const memory = provider({ pastThreads: async () => [{ id: "t1", text: "Thread: G1 jump\nLatest outcome: clipped" }] });
    const [tool] = createMemoryTools({ provider: memory });
    expect((await run(tool!, { mode: "search", query: "tests" })).content).toContain("id m1 · repo:acme/app · verified · evidence: CI run 41");
    expect((await run(tool!, { mode: "past_threads", query: "jump" })).content).toContain("- thread t1\n  Thread: G1 jump");
    await run(tool!, { mode: "revise", id: "m1", body: "Start Postgres first.", why: "simpler" });
    expect(memory.revisions).toEqual([{ id: "m1", change: { body: "Start Postgres first." }, why: "simpler" }]);
    expect(await run(tool!, { mode: "retire", id: "m9", why: "old" })).toMatchObject({ ok: false, content: "The person pinned m9." });
    expect((await run(tool!, { mode: "forget" })).ok).toBe(false);
  });

  it("is read-only for search and past threads, a write otherwise", () => {
    const [tool] = createMemoryTools({ provider: provider() });
    expect(tool!.readOnlyWhen?.({ mode: "search" })).toBe(true);
    expect(tool!.readOnlyWhen?.({ mode: "save" })).toBe(false);
  });
});
