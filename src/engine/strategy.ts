/** Agent behavior as data: prompts, capabilities, and meaningful work phases.
 * Phases describe an approach and its progress; they never gate execution or
 * completion. The agent may skip, revisit, or conclude from any phase. */
import type { Sandbox } from "../sandbox/types.js";

export interface ToolResultRecord {
  tool: string;
  ok: boolean;
  meta?: Record<string, unknown>;
}

export interface StrategyPhase {
  id: string;
  goal: string;
  guidance?: string;
}

export interface AgentStrategy {
  name: string;
  phases: StrategyPhase[];
  requiredTools?: string[];
  requiresSandbox?: boolean;
  prepareContext?(
    sandbox: Sandbox | undefined,
    task: string,
  ): Promise<string | undefined>;
  /**
   * The system prompt, whole, or in parts from the most shared to the least
   * (what every run of the agent shares, what one thread shares, what one run
   * has). Parts are joined with a blank line; a client that caches by block
   * caches each on its own (LLMMessage.cacheSplits).
   */
  systemPrompt(args: {
    context?: string;
    summary?: string;
  }): string | readonly string[];
  /**
   * What this run observed that changes from one run to the next (the
   * workspace's state, who is busy, a clock). Rendered after the conversation
   * as turn-scoped state, never in the system message, so it does not break
   * the cached prefix of the system prompt and history. Not saved with the
   * thread and not part of the user's request. `context` is
   * `prepareContext`'s result (or the input's), the same value
   * `systemPrompt` receives.
   */
  turnContext?(args: { context?: string }): string | undefined;
}
