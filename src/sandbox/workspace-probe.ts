import { SandboxGoneError, shq, type ExecResult } from "./types.js";

export interface WorkspaceProbeOptions {
  /** How long a check that got no answer is asked again before the sandbox is reported unavailable. */
  waitMs?: number;
  everyMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Checks that a retained sandbox still holds its workspace (`<workspace>/.git`).
 *
 * Only a check that ran and answered "missing" means the workspace is gone. A check that got no
 * answer (its command failed, or was killed: on Stathmos, the in-machine agent restarting after an
 * out-of-memory kill) is asked again for up to `waitMs`, then reported as unavailable, never as
 * gone: a consumer replaces a gone sandbox and leaves the old one running, with its work in it.
 */
export async function checkRetainedWorkspace(
  id: string,
  workspace: string,
  run: (command: string) => Promise<ExecResult>,
  options: WorkspaceProbeOptions = {},
): Promise<void> {
  const waitMs = options.waitMs ?? 60_000;
  const everyMs = options.everyMs ?? 2_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const command = `[ -d ${shq(workspace)}/.git ] && echo ok || echo missing`;
  let waited = 0;
  for (;;) {
    const probe = await run(command);
    const answer = probe.exitCode === 0 ? probe.stdout.trim() : "";
    if (answer === "ok") return;
    if (answer === "missing") throw new SandboxGoneError(`retained sandbox ${id} has no workspace`, id);
    if (waited >= waitMs) {
      const why = (probe.stderr || probe.output || `exit ${probe.exitCode}`).trim().slice(0, 300);
      throw new Error(`retained sandbox ${id} is unavailable: its workspace check got no answer for ${Math.round(waited / 1000)} s (${why})`);
    }
    await sleep(everyMs);
    waited += everyMs;
  }
}
