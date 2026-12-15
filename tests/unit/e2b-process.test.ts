/**
 * An E2B process lost with its sandbox (paused, killed or gone) mid-stream, without the network. E2B's handle
 * rejects its wait with a transport error, never an exit; before, the output queues stayed open, so a reader that
 * reads to the end first waited forever and the rejection went unheard (an unhandled rejection ends Node). Vitest
 * fails a test on any unhandled rejection, so each case also proves none escapes.
 */
import { describe, expect, it } from "vitest";
import { CommandExitError, type Sandbox as E2BClient } from "e2b";
import { E2BSandbox, type E2BClientFactory } from "../../src/sandbox/e2b/index.js";

/** A background command whose end the test decides: an exit, a failed exit, or a lost transport. */
function fakeProcessClient() {
  const processes: Array<{
    out: (text: string) => void;
    exit: (code: number) => void;
    lose: () => void;
  }> = [];
  const client = {
    sandboxId: "sb-fake",
    commands: {
      run: async (_command: string, opts?: { background?: boolean; onStdout?: (data: string) => void }) => {
        if (!opts?.background) return { exitCode: 0, stdout: "", stderr: "" };
        let settle!: { resolve: (value: { exitCode: number }) => void; reject: (error: unknown) => void };
        const ended = new Promise<{ exitCode: number }>((resolve, reject) => (settle = { resolve, reject }));
        processes.push({
          out: (text) => opts.onStdout?.(text),
          exit: (code) =>
            code === 0
              ? settle.resolve({ exitCode: 0 })
              : settle.reject(new CommandExitError({ exitCode: code, stdout: "", stderr: "", error: "exit" })),
          lose: () => settle.reject(new Error("SandboxNotRunningError: the sandbox was killed or reached its end of life")),
        });
        return { pid: processes.length, wait: () => ended, kill: async () => true, sendStdin: async () => undefined, closeStdin: async () => undefined };
      },
    },
    getHost: (port: number) => `sb-fake-${port}.e2b.test`,
    getInfo: async () => ({ metadata: {} }),
    kill: async () => true,
  };
  const factory: E2BClientFactory = { create: async () => client as unknown as E2BClient, connect: async () => client as unknown as E2BClient };
  return { factory, processes };
}

async function started() {
  const fake = fakeProcessClient();
  const sandbox = new E2BSandbox({ workspacePath: "/testbed" }, { quiet: true, clientFactory: fake.factory });
  await sandbox.start();
  return { sandbox, processes: fake.processes };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += Buffer.from(chunk).toString();
  return text;
}

describe("E2BSandbox.openProcess, to whatever end", () => {
  it("ends a lost process's output, rejects its wait, and frees its slot", async () => {
    const { sandbox, processes } = await started();
    const handle = await sandbox.openProcess("claude", []);
    const output = collect(handle.stdout);
    processes[0]!.out("partial");
    processes[0]!.lose();
    expect(await output).toBe("partial");
    await expect(handle.wait()).rejects.toThrow(/SandboxNotRunning/);
    // Nothing left running for it: a kill is a no-op, and the eight slots are all free again.
    expect(await handle.kill()).toBe(false);
    const more = await Promise.all(Array.from({ length: 8 }, () => sandbox.openProcess("true", [])));
    expect(more).toHaveLength(8);
  });

  it("lets a reader that never asks how it ended read a lost process to the end", async () => {
    const { sandbox, processes } = await started();
    const handle = await sandbox.openProcess("claude", []);
    const output = collect(handle.stdout);
    processes[0]!.lose();
    // No wait() anywhere: the loss is not an unhandled rejection, and the output still ends.
    expect(await output).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it("still reports an exit, and a failed exit, as before", async () => {
    const { sandbox, processes } = await started();
    const ok = await sandbox.openProcess("true", []);
    const failed = await sandbox.openProcess("false", []);
    processes[0]!.out("done");
    processes[0]!.exit(0);
    processes[1]!.exit(3);
    expect(await collect(ok.stdout)).toBe("done");
    expect(await ok.wait()).toEqual({ exitCode: 0, timedOut: false });
    expect(await failed.wait()).toEqual({ exitCode: 3, timedOut: false });
  });
});
