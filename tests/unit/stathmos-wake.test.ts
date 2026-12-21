/**
 * `spec.wake: false` on the Stathmos adapter, without a daemon: the `stathmos` SDK's client is
 * replaced by a fake that behaves as a sleeping machine does (a call that may wake it resumes it;
 * one that may not throws `MachineAsleepError` and runs nothing). Its real error classes are kept,
 * so the adapter's `instanceof` checks are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MachineAsleepError } from "stathmos";
import { SandboxGoneError } from "../../src/sandbox/types.js";

const world = vi.hoisted(() => ({
  status: "paused" as string,
  clientWake: [] as Array<boolean | undefined>,
  resumed: 0,
  ran: [] as string[],
}));

vi.mock("stathmos", async (importOriginal) => {
  const real = await importOriginal<typeof import("stathmos")>();
  class FakeMachine {
    constructor(
      readonly id: string,
      readonly wake: boolean,
    ) {}
    private gate(): void {
      if (world.status === "running") return;
      if (!this.wake) throw new real.MachineAsleepError(`machine ${this.id} is asleep`, world.status as "paused");
      world.status = "running";
    }
    async resume() {
      this.gate();
      world.resumed++;
      return { id: this.id, status: world.status };
    }
    async refresh() {
      return { id: this.id, status: world.status };
    }
    async exec(command: string) {
      this.gate();
      world.ran.push(command);
      const stdout = command.includes("/.git ] && echo ok") ? "ok\n" : "";
      return { exitCode: 0, stdout, stderr: "", timedOut: false, durationMs: 1 };
    }
    async writeFile() {
      this.gate();
    }
    async spawn() {
      // A WebSocket carries no status: the SDK only knows the stream failed.
      if (world.status !== "running" && !this.wake) throw new real.StathmosError(`process stream to ${this.id} failed`, 0);
      throw new Error("spawn not stubbed for a running machine");
    }
    async runningJobs() {
      this.gate();
      return [];
    }
  }
  class FakeStathmos {
    constructor(private readonly options: { wake?: boolean }) {
      world.clientWake.push(options.wake);
    }
    async get(id: string, options: { wake?: boolean } = {}) {
      return new FakeMachine(id, options.wake ?? this.options.wake ?? true);
    }
  }
  return { ...real, Stathmos: FakeStathmos };
});

const { stathmos } = await import("../../src/sandbox/stathmos/index.js");
const provider = stathmos({ url: "http://stathmos.test" });

beforeEach(() => {
  world.status = "paused";
  world.clientWake = [];
  world.resumed = 0;
  world.ran = [];
});

describe("stathmos wake: false", () => {
  it("adopting a paused machine does not resume it, and says it is asleep", async () => {
    const sandbox = provider.adopt({ id: "m-1", backend: "stathmos" }, { wake: false });
    const err = await sandbox.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MachineAsleepError);
    expect(err).not.toBeInstanceOf(SandboxGoneError);
    expect((err as MachineAsleepError).machineStatus).toBe("paused");
    expect(world.clientWake).toContain(false);
    expect(world.resumed).toBe(0);
    expect(world.ran).toEqual([]);
    expect(world.status).toBe("paused");
  });

  it("exec on a machine that fell asleep throws the asleep error, not an unknown result", async () => {
    world.status = "running";
    const sandbox = provider.adopt({ id: "m-1", backend: "stathmos" }, { wake: false });
    await sandbox.start();
    world.status = "stopped";
    await expect(sandbox.exec("git status")).rejects.toBeInstanceOf(MachineAsleepError);
    await expect(sandbox.killAllJobs!()).rejects.toBeInstanceOf(MachineAsleepError);
    await expect(sandbox.checkpoint("save")).rejects.toBeInstanceOf(MachineAsleepError);
    // The shared git helper fails open on errors; asleep is thrown, not read as "changed".
    await expect(sandbox.hasChangesFrom("main")).rejects.toBeInstanceOf(MachineAsleepError);
    expect(world.status).toBe("stopped");
  });

  it("a process spawn on a sleeping machine throws the asleep error", async () => {
    world.status = "running";
    const sandbox = provider.adopt({ id: "m-1", backend: "stathmos" }, { wake: false });
    await sandbox.start();
    world.status = "archived";
    const err = await sandbox.openProcess!("sleep", ["1"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MachineAsleepError);
    expect((err as MachineAsleepError).machineStatus).toBe("archived");
  });
});

describe("stathmos wake: default", () => {
  it("adopting a paused machine resumes it, and exec wakes it again", async () => {
    const sandbox = provider.adopt({ id: "m-1", backend: "stathmos" });
    await sandbox.start();
    expect(world.clientWake).not.toContain(false);
    expect(world.resumed).toBe(1);
    world.status = "paused";
    const result = await sandbox.exec("git status");
    expect(result.exitCode).toBe(0);
    expect(result.failure).toBeUndefined();
    expect(world.status).toBe("running");
  });
});

describe("wake: false on providers that wake implicitly", () => {
  it("docker, e2b and heyo reject it from start()", async () => {
    const { docker } = await import("../../src/sandbox/docker/index.js");
    const { e2b } = await import("../../src/sandbox/e2b/index.js");
    const { heyo } = await import("../../src/sandbox/heyo/index.js");
    const spec = { adopt: "sb-1", wake: false };
    await expect(docker({ image: "ubuntu:24.04" }).create(spec).start()).rejects.toThrow(/wake: false/);
    await expect(e2b({ template: "base", quiet: true }).create(spec).start()).rejects.toThrow(/wake: false/);
    const heyoConfig = { token: "test", server: "https://example.test", namespace: "test", image: "heyo/bun:latest", sizeClass: "small" as const, diskSizeGb: 4 };
    await expect(heyo(heyoConfig).create(spec).start()).rejects.toThrow(/wake: false/);
  });
});
