# Tool search: deferred tools

Every tool definition is sent with every model call. An agent with fifty
tools pays for all fifty on every step, though most steps use a handful.
Deferred tools are callable but stay out of the model's context until the
model loads them with `tool_search`.

```ts
const agent: Agent = {
  ...createCodingAgent(),
  tools: [readFile, search, editFile, bash],   // always sent
  deferredTools: [webSearch, browser, report], // loaded on demand
  toolSearch: async (query, candidates, limit) => rankWithEmbeddings(query, candidates, limit), // optional
};
```

When `deferredTools` is non-empty the engine adds `tool_search`. Its
description lists every deferred tool with the first sentence of its own
description, so the model knows what exists; the list is fixed for the run.
The model calls `tool_search({ query })` or `tool_search({ names })`; the
found tools are loaded under their real names and stay loaded for the rest of
the run. Without `toolSearch` the engine ranks by keywords over name and
description; a ranking that throws falls back to keywords.

## What the provider receives

- **Anthropic**: every deferred tool, always, with `defer_loading: true`. A
  search result carries `tool_reference` blocks, which the API expands into
  the definitions. The tool list never changes, so the prompt cache holds. A
  loaded tool whose reference is no longer in the messages (compacted away)
  is sent as an ordinary tool so the model keeps it.
- **OpenAI-compatible**: only loaded deferred tools, appended after the core.
  Loading changes the tool list, so the provider's prefix cache misses once
  per search.

## Guarantees

- A deferred tool keeps its name in events, traces, evidence and operation
  journals: nothing downstream sees a wrapper.
- A deferred tool the model calls without searching is loaded and run, not
  refused.
- A resumed conversation re-loads what it had loaded (its references and the
  deferred tools it called).
- Pending operations of deferred tools are reconciled on resume whether or
  not the tool is loaded.
- A read-only team member's deferred tools are filtered by the same rule as
  its core tools.
