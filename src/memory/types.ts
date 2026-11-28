/**
 * Memory is consumer-owned: what an agent keeps across runs. Anchor supplies
 * the one `memory` tool, its rules, and the prompt block a run starts with;
 * the consumer owns storage, search, scopes, trust and every refusal.
 */

export type MemoryStatus = "unverified" | "verified" | "retired";

/**
 * A place a memory can belong to, as the consumer defines it: the person
 * themselves, a repository, a robot. The tool offers exactly these.
 */
export interface MemoryScope {
  /** The value the tool passes back, e.g. "user" or "repo". */
  name: string;
  /** What belongs here, in words the model reads. */
  description: string;
  /** Whether a memory here names which one (a repository, a robot). */
  keyed: boolean;
  /** The keys this run may write to, when keyed; shown to the model. */
  keys?: readonly string[];
}

/** One memory as a run starts with it. */
export interface MemoryIndexEntry {
  id: string;
  scope: string;
  scopeKey: string | null;
  title: string;
  body: string;
  status: MemoryStatus;
  /**
   * A standing preference of the person's: the prompt carries it in full,
   * because a title alone hides the instruction in its body. Everything else
   * is listed by title, for search to open.
   */
  standing: boolean;
}

export interface MemoryHit {
  id: string;
  scope: string;
  scopeKey: string | null;
  title: string;
  body: string;
  status: MemoryStatus;
  /** The person owns its words: agents may read it, never change it. */
  pinned: boolean;
  evidence: string | null;
}

/** An earlier run or thread as the consumer summarises it: the story behind the lessons. */
export interface MemoryEpisode {
  id: string;
  text: string;
}

export interface MemorySave {
  scope: string;
  scopeKey: string | null;
  title: string;
  body: string;
  /** What backs it; without evidence the consumer marks it unverified. */
  evidence: string | null;
}

export interface MemoryChange {
  title?: string;
  body?: string;
  evidence?: string | null;
}

export type MemoryResult =
  | { ok: true; id: string; title: string; status: MemoryStatus }
  | { ok: false; reason: string; twin?: { id: string; title: string; body: string } };

export interface MemoryProvider {
  /** The scopes this run may use. Read once, when the tool is built. */
  scopes(): readonly MemoryScope[];
  /** What a run starts with: standing preferences and the most relevant titles. */
  index(): Promise<readonly MemoryIndexEntry[]>;
  search(query: string, limit: number): Promise<readonly MemoryHit[]>;
  /** Earlier runs or threads that bear on a question. Absent: the tool offers no past_threads mode. */
  pastThreads?(query: string, limit: number): Promise<readonly MemoryEpisode[]>;
  save(memory: MemorySave): Promise<MemoryResult>;
  revise(id: string, change: MemoryChange, why: string): Promise<MemoryResult>;
  retire(id: string, why: string): Promise<MemoryResult>;
}
