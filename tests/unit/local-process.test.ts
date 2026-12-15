import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { local } from "../../src/sandbox/local/index.js";

const roots: string[] = [];
async function sandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), "anchor-process-"));
  roots.push(root);
  const box = local({ rootDir: root, quiet: true }).create({});
  await box.start();
  return box;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += Buffer.from(chunk).toString();
  return text;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe("LocalSandbox.openProcess", () => {
  it("streams stdin to stdout and returns the exit code", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("cat", []);
    await handle.write("hello");
    await handle.endInput();
    const output = await collect(handle.stdout);
    const exit = await handle.wait();

    expect(output).toBe("hello");
    expect(exit.exitCode).toBe(0);
    expect(exit.timedOut).toBe(false);
    await box.destroy();
  });

  it("kills a process that ignores stdin", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("sleep", ["30"]);
    await handle.kill("SIGKILL");
    const exit = await handle.wait();
    expect(exit.exitCode).not.toBe(0);
    await box.destroy();
  });

  it("times out and reports the deadline", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("sleep", ["30"], {
      timeoutSecs: 1,
    });
    const exit = await handle.wait();
    expect(exit.timedOut).toBe(true);
    await box.destroy();
  });

  it("closes open processes when the sandbox is destroyed", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("sleep", ["30"]);
    await box.destroy();
    const exit = await handle.wait();
    expect(exit.exitCode).not.toBe(0);
  });

  it("ends a process that could not run: its output ends, its wait rejects, its slot is freed", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("anchor-no-such-binary", []);
    // A reader that reads to the end first, and never waits forever.
    expect(await collect(handle.stdout)).toBe("");
    await expect(handle.wait()).rejects.toThrow(/ENOENT/);
    // All eight slots are free again.
    const more = await Promise.all(Array.from({ length: 8 }, () => box.openProcess!("true", [])));
    await Promise.all(more.map((one) => one.wait()));
    await box.destroy();
  });

  it("never leaves a failure unhandled when nobody asks how it ended", async () => {
    const box = await sandbox();
    const handle = await box.openProcess!("anchor-no-such-binary", []);
    expect(await collect(handle.stdout)).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await box.destroy();
  });

  it("stops listening to its abort signal once it has ended", async () => {
    const box = await sandbox();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const handle = await box.openProcess!("true", [], { signal: controller.signal });
    expect((await handle.wait()).timedOut).toBe(false);
    // A long-lived signal (a whole run's) must not keep every ended process alive through its listener.
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    await box.destroy();
  });
});
