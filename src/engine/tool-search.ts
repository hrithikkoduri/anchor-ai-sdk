/**
 * Deferred tools: an agent's tools that are not sent to the model until it
 * asks for them with `tool_search`. A run keeps a small core in every request
 * and loads the rest on demand, under their real names, so everything that
 * reads a call by its tool name (traces, dashboards, recovery) is unchanged.
 *
 * Loading never edits the prompt the provider has cached where the provider
 * can avoid it: Anthropic receives every deferred tool with `defer_loading`
 * and the search result carries `tool_reference` blocks; an OpenAI-compatible
 * provider simply receives the loaded tools from then on.
 */
import type { LLMMessage } from "../llm/types.js";
import { defineTool, type Tool, type ToolDefinition } from "../tools/types.js";

export const TOOL_SEARCH = "tool_search";

/** Picks the deferred tools that answer a query, best first. Names outside `candidates` are ignored. */
export type ToolSearchFn = (
  query: string,
  candidates: readonly ToolDefinition[],
  limit: number,
) => Promise<readonly string[]> | readonly string[];

/** How many tools one search loads when the caller does not say. */
export const TOOL_SEARCH_LIMIT = 3;

/** Words that say nothing about which tool is meant. */
const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i in into is it its me my of on or that the this to up use was what when where which with you your".split(" "),
);

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));

/**
 * Keyword ranking over name and description (BM25 without the length
 * normalisation the short catalog does not need). A word in a tool's name
 * counts three times; a rare word counts more than a common one.
 */
export function keywordToolSearch(
  query: string,
  candidates: readonly ToolDefinition[],
  limit: number,
): string[] {
  const terms = [...new Set(words(query))];
  if (terms.length === 0) return [];
  const docs = candidates.map((tool) => {
    const counts = new Map<string, number>();
    const add = (word: string, weight: number) =>
      counts.set(word, (counts.get(word) ?? 0) + weight);
    for (const word of words(tool.name.replace(/_/g, " "))) add(word, 3);
    for (const word of words(tool.description)) add(word, 1);
    return { name: tool.name, counts };
  });
  const idf = (term: string) => {
    const having = docs.filter((doc) => doc.counts.has(term)).length;
    return Math.log(1 + (docs.length - having + 0.5) / (having + 0.5));
  };
  return docs
    .map((doc) => ({
      name: doc.name,
      score: terms.reduce((sum, term) => {
        const tf = doc.counts.get(term) ?? 0;
        return sum + (tf === 0 ? 0 : idf(term) * ((tf * 2.2) / (tf + 1.2)));
      }, 0),
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.name);
}

/** The first sentence of a description, short enough for a catalog line. */
export function catalogLine(tool: ToolDefinition): string {
  const first = tool.description.split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? "";
  const summary = first.length > 140 ? `${first.slice(0, 137)}...` : first;
  return `- ${tool.name}: ${summary}`;
}

/**
 * The tools a resumed conversation had already loaded: the references its
 * searches returned, and any deferred tool it called.
 */
export function loadedInHistory(
  messages: readonly LLMMessage[],
  deferred: ReadonlySet<string>,
): Set<string> {
  const loaded = new Set<string>();
  for (const message of messages) {
    for (const name of message.toolReferences ?? [])
      if (deferred.has(name)) loaded.add(name);
    for (const call of message.tool_calls ?? [])
      if (deferred.has(call.name)) loaded.add(call.name);
  }
  return loaded;
}

export interface ToolSearchToolOptions {
  /** Every deferred tool, in a stable order. */
  deferred: readonly Tool[];
  /** Whether a deferred tool is loaded already. */
  isLoaded: (name: string) => boolean;
  /** Make a deferred tool callable for the rest of the run. */
  load: (name: string) => void;
  /** The host's ranking; keyword ranking when absent or when it fails. */
  search?: ToolSearchFn;
}

/** The one tool that loads the others. Its description is the catalog, so it never changes during a run. */
export function createToolSearchTool(options: ToolSearchToolOptions): Tool {
  const definitions = options.deferred.map((tool) => tool.definition);
  const known = new Set(definitions.map((tool) => tool.name));
  return defineTool(
    {
      name: TOOL_SEARCH,
      description:
        "Load tools you do not have yet. Search by what you need to do, or name the tools to load. " +
        "Loaded tools stay available for the rest of this run; call them directly by name.\n" +
        "Tools you can load:\n" +
        definitions.map(catalogLine).join("\n"),
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What you need to do, in a few words.",
          },
          names: {
            type: "array",
            items: { type: "string" },
            description: "Exact tool names from the list to load.",
          },
          limit: {
            type: "number",
            description: `How many tools a query loads (default ${TOOL_SEARCH_LIMIT}).`,
          },
        },
      },
    },
    async (input) => {
      const named = Array.isArray(input.names)
        ? input.names.map(String).filter((name) => known.has(name))
        : [];
      const query = typeof input.query === "string" ? input.query.trim() : "";
      const limit =
        typeof input.limit === "number" && input.limit >= 1
          ? Math.min(Math.floor(input.limit), definitions.length)
          : TOOL_SEARCH_LIMIT;
      let found: readonly string[] = [];
      if (query) {
        try {
          found = options.search
            ? await options.search(query, definitions, limit)
            : keywordToolSearch(query, definitions, limit);
        } catch {
          found = keywordToolSearch(query, definitions, limit);
        }
      }
      const names = [
        ...new Set([...named, ...found.filter((name) => known.has(name))]),
      ];
      if (names.length === 0)
        return {
          ok: false,
          content: `No tool matches. Tools you can load: ${[...known].join(", ")}.`,
        };
      const fresh = names.filter((name) => !options.isLoaded(name));
      for (const name of fresh) options.load(name);
      const already = names.filter((name) => !fresh.includes(name));
      return {
        ok: true,
        content:
          `Loaded ${names.join(", ")}; call ${names.length === 1 ? "it" : "them"} directly.` +
          (already.length ? ` (${already.join(", ")} already loaded.)` : ""),
        meta: { toolReferences: names },
      };
    },
    { readOnly: true, verb: "Finding tools" },
  );
}
