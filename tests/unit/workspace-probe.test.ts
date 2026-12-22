import { describe, expect, it } from "vitest";
import { checkRetainedWorkspace } from "../../src/sandbox/workspace-probe.js";
import { SandboxGoneError, type ExecResult } from "../../src/sandbox/types.js";

const answer = (stdout: string, exitCode = 0): ExecResult => ({ exitCode, stdout, stderr: "", output: stdout, timedOut: false, durationMs: 1 });
const noAnswer: ExecResult = {
  exitCode: -1,
  stdout: "",
  stderr: "Execution request failed; command completion is unknown: agent not listening",
  output: "",
  timedOut: false,
  durationMs: 1,
};

function runs(...results: ExecResult[]) {
  let i = 0;
  const calls: string[] = [];
  return { calls, run: async (command: string) => (calls.push(command), results[Math.min(i++, results.length - 1)]!) };
}
const fast = { everyMs: 1_000, waitMs: 3_000, sleep: async () => {} };

describe("checkRetainedWorkspace", () => {
  it("passes when the workspace is there", async () => {
    const r = runs(answer("ok\n"));
    await expect(checkRetainedWorkspace("sb-1", "/home/user/repo", r.run, fast)).resolves.toBeUndefined();
    expect(r.calls[0]).toContain("'/home/user/repo'/.git");
  });

  it("says gone only when the check ran and answered missing", async () => {
    const r = runs(answer("missing\n"));
    await expect(checkRetainedWorkspace("sb-1", "/home/user/repo", r.run, fast)).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("asks again when the check got no answer, and passes once it does", async () => {
    const r = runs(noAnswer, answer("", 137), answer("ok"));
    await expect(checkRetainedWorkspace("sb-1", "/home/user/repo", r.run, fast)).resolves.toBeUndefined();
    expect(r.calls).toHaveLength(3);
  });

  it("reports a check that never answers as unavailable, never as gone", async () => {
    const r = runs(noAnswer);
    const err = await checkRetainedWorkspace("sb-1", "/home/user/repo", r.run, fast).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SandboxGoneError);
    expect(String(err)).toMatch(/is unavailable: its workspace check got no answer for 3 s/);
    expect(r.calls).toHaveLength(4);
  });
});
