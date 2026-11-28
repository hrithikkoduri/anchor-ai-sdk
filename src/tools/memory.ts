/**
 * memory — what an agent keeps across runs, through a consumer-owned
 * provider. One tool, a mode per action: search what earlier work learned,
 * find past threads, save what was just learned, revise or retire a memory
 * that no longer holds.
 *
 * When to save is the agent's judgment, guided by the rules in this
 * description; the provider enforces everything else (scopes, size,
 * duplicates, the person's pinned words). Results are untrusted tool output,
 * never system instructions.
 */
import { memoryPlace, type MemoryHit, type MemoryProvider, type MemoryResult } from "../memory/index.js";
import { defineTool, type Tool } from "./types.js";

export interface MemoryToolsOptions {
  /** No provider means no tools, preserving the default behavior. */
  provider?: MemoryProvider;
  /** Applied to words before they are saved, e.g. to strip secrets. */
  redact?: (text: string) => string;
  /** Results per search. Default 8. */
  searchLimit?: number;
  /** Results per past_threads. Default 5. */
  pastThreadsLimit?: number;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function answer(result: MemoryResult, done: string): { ok: boolean; content: string } {
  if (result.ok) return { ok: true, content: `${done} "${result.title}" (id ${result.id}, ${result.status}).` };
  const twin = result.twin ? `\nExisting memory (id ${result.twin.id}): ${result.twin.title}\n${result.twin.body}` : "";
  return { ok: false, content: `${result.reason}${twin}` };
}

function hits(found: readonly MemoryHit[]): string {
  if (found.length === 0) return "No memory matches. Nothing earlier work learned applies; go on from what you see.";
  return found
    .map(
      (hit) =>
        `- id ${hit.id} · ${memoryPlace(hit)} · ${hit.pinned ? "pinned by the person" : hit.status}${hit.evidence ? ` · evidence: ${hit.evidence}` : ""}\n  ${hit.title}\n  ${hit.body.replace(/\n/g, "\n  ")}`,
    )
    .join("\n");
}

export function createMemoryTools(opts: MemoryToolsOptions = {}): Tool[] {
  if (!opts.provider) return [];
  const provider = opts.provider;
  const redact = opts.redact ?? ((value: string) => value);
  const searchLimit = Math.max(1, Math.floor(opts.searchLimit ?? 8));
  const pastLimit = Math.max(1, Math.floor(opts.pastThreadsLimit ?? 5));
  const scopes = provider.scopes();
  const past = typeof provider.pastThreads === "function";
  const modes = ["search", ...(past ? ["past_threads"] : []), "save", "revise", "retire"];
  const scopeLines = scopes.map(
    (scope) => `${scope.name}: ${scope.description}${scope.keyed ? ` (scope_key: ${scope.keys?.length ? scope.keys.join(", ") : "the one it is about"})` : " (no scope_key)"}`,
  );

  return [
    defineTool(
      {
        name: "memory",
        description: [
          "What is kept across runs. Modes:",
          "search: find what earlier work learned, or what the person told you. Search before work an earlier lesson might already answer.",
          ...(past
            ? [
                "past_threads: find earlier threads that bear on a question, each with what was asked, the outcome and the lessons saved. Use it when the person refers to earlier work ('like last time'), or before repeating an attempt that may already have been made, even when no lesson was saved.",
              ]
            : []),
          "save: the moment you learn something later work should know: a preference or correction the person stated, a fact that took real work to find, or a result (what was tried, what the evidence showed). One fact or lesson per memory, in plain words. Give `evidence` when something backs it: an eval, a test run, a measurement, the file you read, or the person's own words quoted. Without evidence it is kept as unverified. Never save secrets, credentials, or what the conversation already shows plainly. Say you remembered something only after this tool answered Saved.",
          "revise: correct a memory that new evidence contradicts or that is out of date, with `why`.",
          "retire: stop later work seeing a memory that no longer holds, with `why`.",
          "Memories the person pinned are read-only.",
          `Scopes: ${scopeLines.join("; ")}.`,
        ].join("\n"),
        parameters: {
          type: "object",
          properties: {
            mode: { type: "string", enum: modes },
            query: { type: "string", description: `search${past ? ", past_threads" : ""}: what you want to know, in words.` },
            scope: { type: "string", enum: scopes.map((scope) => scope.name), description: "save: where the memory belongs." },
            scope_key: { type: "string", description: "save: which one, for a keyed scope." },
            title: { type: "string", description: "save, revise: one line that says the fact or lesson." },
            body: { type: "string", description: "save, revise: the memory itself, a few sentences at most." },
            evidence: { type: "string", description: "save, revise: what backs it." },
            id: { type: "string", description: "revise, retire: the memory's id, from search." },
            why: { type: "string", description: "revise, retire: why it changed." },
          },
          required: ["mode"],
          additionalProperties: false,
        },
      },
      async (input) => {
        const mode = text(input.mode);
        const clean = (value: unknown) => redact(text(value));
        if (mode === "search") {
          const query = text(input.query);
          if (!query) return { ok: false, content: "search needs a query." };
          return { ok: true, content: hits(await provider.search(query, searchLimit)) };
        }
        if (mode === "past_threads" && provider.pastThreads) {
          const query = text(input.query);
          if (!query) return { ok: false, content: "past_threads needs a query." };
          const found = await provider.pastThreads(query, pastLimit);
          if (found.length === 0) return { ok: true, content: "No earlier thread matches. Go on from what you see." };
          return { ok: true, content: found.map((hit) => `- thread ${hit.id}\n  ${hit.text.replace(/\n/g, "\n  ")}`).join("\n") };
        }
        if (mode === "save") {
          const scope = scopes.find((candidate) => candidate.name === text(input.scope));
          if (!scope) return { ok: false, content: `save needs a scope: ${scopes.map((candidate) => candidate.name).join(", ")}.` };
          const scopeKey = scope.keyed ? text(input.scope_key) || null : null;
          if (scope.keyed && !scopeKey) return { ok: false, content: `scope ${scope.name} needs a scope_key.` };
          const result = await provider.save({ scope: scope.name, scopeKey, title: clean(input.title), body: clean(input.body), evidence: clean(input.evidence) || null });
          return answer(result, "Saved");
        }
        const id = text(input.id);
        if (mode === "revise" || mode === "retire") {
          if (!id) return { ok: false, content: `${mode} needs the memory's id.` };
          if (mode === "retire") return answer(await provider.retire(id, text(input.why)), "Retired");
          const title = clean(input.title);
          const body = clean(input.body);
          const evidence = input.evidence === undefined ? undefined : clean(input.evidence) || null;
          const result = await provider.revise(id, { ...(title ? { title } : {}), ...(body ? { body } : {}), ...(evidence !== undefined ? { evidence } : {}) }, text(input.why));
          return answer(result, "Revised");
        }
        return { ok: false, content: `mode must be one of: ${modes.join(", ")}.` };
      },
      {
        verb: (input) => (input.mode === "past_threads" ? "Searching past threads" : input.mode === "search" ? "Searching memory" : "Updating memory"),
        readOnlyWhen: (input) => input.mode === "search" || input.mode === "past_threads",
      },
    ),
  ];
}
