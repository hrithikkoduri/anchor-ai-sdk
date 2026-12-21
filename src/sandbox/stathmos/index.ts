/**
 * StathmosSandbox — the `Sandbox` interface on Stathmos machines: Firecracker microVMs that stay
 * for weeks, pause to disk when idle, and wake on the next call (a `stathmosd` daemon).
 *
 * Built on the `stathmos` SDK, which talks to the daemon.
 *
 *   - lifecycle: create (from a template snapshot, about a second) → exec → destroy, or pause
 *     when the sandbox is retained; adopt wakes the same machine with its memory intact
 *   - commands go straight to the daemon, which holds the call open as long as the command runs;
 *     with `backgroundAfterSecs` a long one comes back as a daemon job (no polling the machine)
 *   - processes stream over a WebSocket; stdin, signals and exit codes are real
 *   - checkpoints are plain git commits, like the other backends
 *   - with `spec.wake: false` nothing this sandbox does wakes a sleeping machine: a call on a
 *     paused, stopped or archived machine throws `MachineAsleepError` instead
 */
import { randomUUID } from "node:crypto";
import { Job, MachineAsleepError, Stathmos, StathmosError, type ExecResult as MachineResult, type Machine } from "stathmos";
import { ByteQueue } from "../process.js";
import type { ProviderHealth, SandboxProvider } from "../provider.js";
import { checkpointVia, hasChangesFromVia, reservedScratchPrepCommand, type GitAccess } from "../git.js";
import {
  clampTimeout,
  newSandboxId,
  shq,
  SandboxGoneError,
  type Checkpoint,
  type ExecOptions,
  type ExecResult,
  type ProcessHandle,
  type ProcessOptions,
  type Sandbox,
  type SandboxSpec,
} from "../types.js";
export { Job, Machine, MachineAsleepError, Stathmos, StathmosError } from "stathmos";
export type { MachineRecord, SleepingStatus, TemplateInfo } from "stathmos";

export interface StathmosSandboxConfig {
  /** The daemon's address, e.g. http://127.0.0.1:7070. */
  url: string;
  /** Sent as a bearer token when the daemon requires one. */
  token?: string;
  /** The machine template (an image with the agent installed). Default "base". */
  template?: string;
  vcpus?: number;
  memoryMib?: number;
  /** Grow each machine's disk to this size. Default: the template's size. */
  diskMib?: number;
}

/** Stathmos machines as a sandbox provider. */
export function stathmos(cfg: StathmosSandboxConfig): SandboxProvider {
  const client = new Stathmos({ url: cfg.url, token: cfg.token });
  return {
    name: "stathmos",
    capabilities: {
      fork: false,
      retain: true,
      remoteCheckpoint: true,
      egressControl: false,
      localPath: false,
      processStream: true,
      previewPort: false,
    },
    create: (spec) => new StathmosSandbox(spec, cfg),
    adopt: (handle, spec = {}) => new StathmosSandbox({ ...spec, adopt: handle.id }, cfg),
    isGone: (error) => error instanceof SandboxGoneError,
    // Memory to disk, Firecracker stopped: the host's memory is free until the next call.
    // The product decided the sandbox is unused (as E2B's pause, unconditional): open streams such
    // as a file watcher are cut, and reconnect after the next wake.
    suspend: async (handle) => {
      await (await client.get(handle.id)).pause({ force: true });
    },
    release: async (handle) => {
      try {
        await (await client.get(handle.id)).delete();
      } catch (err) {
        if (!(err instanceof StathmosError && err.status === 404)) throw err;
      }
    },
    probe: () => probeStathmos(client, cfg.url),
  };
}

export async function probeStathmos(client: Stathmos, url: string): Promise<ProviderHealth> {
  try {
    const health = await client.health();
    const machines = await client.list().catch(() => undefined);
    const running = machines?.filter((m) => m.status === "running").length;
    const detail = [url, `stathmosd ${health.version}`, ...(machines ? [`${machines.length} machine(s), ${running} running`] : [])];
    return { ok: health.ok, name: "stathmos", detail: detail.join(" · "), info: { version: health.version, machines: machines?.length } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, name: "stathmos", detail: message.split("\n")[0] ?? message };
  }
}

export class StathmosSandbox implements Sandbox {
  readonly backend = "stathmos" as const;
  readonly id: string;
  readonly workspace: string;
  // On the workspace disk (/home/user), so a rebase onto a newer template keeps them, as E2B's
  // layout does.
  readonly scratch = "/home/user/.anchor";

  private readonly client: Stathmos;
  /** False: never wake a sleeping machine; calls on one throw `MachineAsleepError` (`spec.wake`). */
  private readonly wake: boolean;
  private machine?: Machine;
  private readonly processes = new Map<string, ProcessHandle>();
  private started = false;
  private destroyed = false;

  constructor(
    private readonly spec: SandboxSpec,
    private readonly cfg: StathmosSandboxConfig,
  ) {
    this.id = spec.adopt ?? newSandboxId();
    this.workspace = spec.workspacePath ?? "/home/user/repo";
    this.wake = spec.wake ?? true;
    this.client = new Stathmos({ url: cfg.url, token: cfg.token, wake: this.wake });
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.spec.localPath) throw new Error("the stathmos backend runs on another machine; localPath is not supported");
    if (this.spec.egress === "none") {
      throw new Error("the stathmos backend has no egress control yet — it declares egressControl: false");
    }
    if (this.spec.adopt) {
      try {
        this.machine = await this.client.get(this.id);
        // Without wake the calls below find out: a machine asleep throws MachineAsleepError.
        if (this.wake) await this.machine.resume();
      } catch (err) {
        if (err instanceof MachineAsleepError) throw err;
        if (err instanceof StathmosError && err.status === 404) {
          throw new SandboxGoneError(`retained sandbox ${this.id} no longer exists`, this.id);
        }
        throw new Error(`retained sandbox ${this.id} is unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.setupGitCredentials();
      const probe = await this.guest(`[ -d ${shq(this.workspace)}/.git ] && echo ok || echo missing`, { cwd: "/", timeoutSecs: 30 });
      if (probe.stdout.trim() !== "ok") throw new SandboxGoneError(`retained sandbox ${this.id} has no workspace`, this.id);
      await this.prepareScratch();
      this.started = true;
      return;
    }
    this.machine = await this.client.create({
      id: this.id,
      template: this.spec.image ?? this.cfg.template ?? "base",
      vcpus: this.cfg.vcpus,
      memoryMib: this.cfg.memoryMib,
      diskMib: this.cfg.diskMib,
    });
    await this.ensureGit();
    if (this.spec.workspacePath) {
      await this.verifyWorkspace();
      await this.configureGitIdentity();
    } else {
      await this.setupGitCredentials();
      await this.cloneRepo();
    }
    await this.prepareScratch();
    this.started = true;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    this.assertUsable();
    return this.guest(command, { ...opts, cwd: opts.cwd ?? this.workspace });
  }

  async openProcess(command: string, args: string[], opts: ProcessOptions = {}): Promise<ProcessHandle> {
    this.assertUsable();
    const id = randomUUID();
    const stdout = new ByteQueue();
    const stderr = new ByteQueue();
    const proc = await this.vm()
      .spawn([command, ...args].map(shq).join(" "), {
        cwd: opts.cwd ?? this.workspace,
        env: { ...this.spec.env, ...opts.env },
        timeoutSecs: clampTimeout(opts.timeoutSecs ?? 3600),
      })
      .catch((err: unknown) => this.asleepOr(err));
    let finished: { exitCode: number; signal?: string; timedOut: boolean } | undefined;
    proc.onStdout((chunk) => stdout.push(Buffer.from(chunk)));
    proc.onStderr((chunk) => stderr.push(Buffer.from(chunk)));
    const exit = proc.exit.then((result) => {
      finished = { exitCode: result.exitCode, ...(result.signal ? { signal: result.signal } : {}), timedOut: result.timedOut };
      stdout.close();
      stderr.close();
      this.processes.delete(id);
      opts.signal?.removeEventListener("abort", abort);
      return finished;
    });
    const kill = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
      if (finished) return false;
      proc.kill(signal);
      return true;
    };
    const abort = () => void kill("SIGKILL");
    if (opts.signal) {
      if (opts.signal.aborted) abort();
      else opts.signal.addEventListener("abort", abort, { once: true });
    }
    const handle: ProcessHandle = {
      id,
      stdout,
      stderr,
      write: async (data) => {
        if (!finished) proc.write(data);
      },
      endInput: async () => {
        if (!finished) proc.endInput();
      },
      wait: () => exit,
      kill,
    };
    this.processes.set(id, handle);
    return handle;
  }

  async pollJob(jobId: string, meta?: { startedAt?: number; timeoutSecs?: number }): Promise<ExecResult | undefined> {
    this.assertUsable();
    try {
      const state = await this.vm().job(jobId).state();
      if (state.status === "running") return undefined;
      if (state.status === "done") return toResult(state.result);
      return unknownResult(`background job ${jobId} failed: ${state.error}`, meta?.startedAt);
    } catch (err) {
      if (err instanceof StathmosError && err.status === 404) {
        return unknownResult(`background job ${jobId} is unknown (its result was already collected, or the daemon restarted)`, meta?.startedAt);
      }
      throw err;
    }
  }

  async killJob(jobId: string): Promise<boolean> {
    this.assertUsable();
    return this.vm().job(jobId).kill();
  }

  async killAllJobs(): Promise<number> {
    this.assertUsable();
    let killed = 0;
    for (const job of await this.vm().runningJobs()) if (await this.vm().job(job).kill()) killed++;
    return killed;
  }

  async checkpoint(message: string, opts?: { push?: string }): Promise<Checkpoint> {
    this.assertUsable();
    return this.surfacingAsleep((access) => checkpointVia(access, message, opts ?? {}));
  }

  async hasChangesFrom(ref: string): Promise<boolean> {
    this.assertUsable();
    return this.surfacingAsleep((access) => hasChangesFromVia(access, ref));
  }

  async fork(): Promise<Sandbox> {
    throw new Error("fork() is not implemented for the stathmos backend yet");
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    for (const handle of [...this.processes.values()]) {
      await handle.kill("SIGKILL").catch(() => undefined);
      await handle.wait().catch(() => undefined);
    }
    this.processes.clear();
    this.destroyed = true;
    if (this.spec.keep || this.spec.retain) {
      // Keep it running: letting go of a handle is not idleness. Another holder (a run, the
      // dashboard) may be using the same machine right now; the daemon pauses it once it is
      // really idle, and the product can suspend it explicitly through the provider.
      process.stderr.write(`${this.spec.keep ? "keeping sandbox for debugging" : "retained sandbox for thread continuation"}: ${this.id}\n`);
      return;
    }
    try {
      await this.vm().delete();
    } catch (err) {
      if (!(err instanceof StathmosError && err.status === 404)) throw err;
    }
  }

  // --- internals -----------------------------------------------------------

  /** The machine, set by start(). */
  private vm(): Machine {
    if (!this.machine) throw new Error(`sandbox ${this.id} not started — call start() first`);
    return this.machine;
  }

  private assertUsable(): void {
    if (!this.started) throw new Error(`sandbox ${this.id} not started — call start() first`);
    if (this.destroyed) throw new Error(`sandbox ${this.id} was destroyed`);
  }

  private async guest(command: string, opts: ExecOptions): Promise<ExecResult> {
    const timeoutSecs = clampTimeout(opts.timeoutSecs);
    const cwd = opts.cwd ?? "/";
    const env = { ...this.spec.env, ...opts.env };
    const started = Date.now();
    try {
      const reply =
        opts.backgroundAfterSecs !== undefined
          ? await this.vm().execOrJob(command, { cwd, env, timeoutSecs, backgroundAfterSecs: opts.backgroundAfterSecs })
          : await this.vm().exec(command, { cwd, env, timeoutSecs });
      if (reply instanceof Job) {
        // A detached job lives in the daemon, which keeps the machine awake while it runs.
        this.spec.retain = true;
        const after = opts.backgroundAfterSecs ?? 0;
        return {
          exitCode: -1,
          stdout: "",
          stderr: "",
          output: `Command still running after ${after}s; moved to the background (${reply.id}).`,
          timedOut: false,
          durationMs: Date.now() - started,
          background: { jobId: reply.id },
        };
      }
      return toResult(reply);
    } catch (err) {
      // Nothing ran: the machine sleeps and this sandbox may not wake it. Not unknown, not gone.
      if (err instanceof MachineAsleepError) throw err;
      if (err instanceof StathmosError && err.status === 404) throw new SandboxGoneError(`sandbox ${this.id} no longer exists`, this.id);
      return unknownResult(`Execution request failed; command completion is unknown: ${err instanceof Error ? err.message : String(err)}`, started);
    }
  }

  /**
   * A spawn that may not wake its machine fails as a plain stream error (a WebSocket carries no
   * status): when the machine is not running, say so with `MachineAsleepError`. Reading the record
   * never wakes it.
   */
  private async asleepOr(err: unknown): Promise<never> {
    if (this.wake || err instanceof MachineAsleepError) throw err;
    const status = await this.vm()
      .refresh()
      .then((record) => record.status)
      .catch(() => undefined);
    if (status && status !== "running") throw new MachineAsleepError(`machine ${this.id} is ${status} and this sandbox may not wake it`, status);
    throw err;
  }

  /**
   * The shared git helpers fail open on errors (`hasChangesFromVia` answers "changed"); a machine
   * asleep is not a failure to paper over, so it is thrown after them.
   */
  private async surfacingAsleep<T>(run: (access: GitAccess) => Promise<T>): Promise<T> {
    let asleep: MachineAsleepError | undefined;
    const note = <R>(call: Promise<R>): Promise<R> =>
      call.catch((err: unknown) => {
        if (err instanceof MachineAsleepError) asleep ??= err;
        throw err;
      });
    const base = this.gitAccess();
    const result = await run({ git: (args, opts) => note(base.git(args, opts)), shell: (command, opts) => note(base.shell(command, opts)) }).catch((err: unknown) => {
      throw asleep ?? err;
    });
    if (asleep) throw asleep;
    return result;
  }

  private gitAccess(): GitAccess {
    return {
      git: async (args, opts) => {
        const r = await this.exec(`git ${args.map((arg) => shq(arg)).join(" ")}`, { timeoutSecs: opts?.timeoutSecs ?? 120 });
        if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed (${r.exitCode}): ${r.output.trim()}`);
        return r.stdout;
      },
      shell: (command, opts) => this.exec(command, opts),
    };
  }

  private async prepareScratch(): Promise<void> {
    await this.guest(`mkdir -p ${shq(this.workspace)} && ${reservedScratchPrepCommand()}`, { cwd: "/", timeoutSecs: 60 });
  }

  private async ensureGit(): Promise<void> {
    const probe = await this.guest("command -v git || true", { cwd: "/", timeoutSecs: 60 });
    if (probe.stdout.trim() !== "") return;
    const install = await this.guest("apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git", { cwd: "/", timeoutSecs: 300 });
    if (install.exitCode !== 0) throw new Error(`Git installation did not complete successfully: ${install.output.trim()}`);
  }

  private async setupGitCredentials(): Promise<void> {
    const tokenFor = this.spec.git?.token;
    if (!tokenFor) return;
    const host = this.spec.git?.host ?? httpsHost(this.spec.repoUrl);
    if (!host) return;
    const username = this.spec.git?.username ?? "x-access-token";
    const creds = `https://${username}:${await tokenFor()}@${host}\n`;
    await this.vm().writeFile("/etc/git-credentials", creds, 0o600);
    const r = await this.guest(`git config --global credential.helper "store --file=/etc/git-credentials"`, { cwd: "/", timeoutSecs: 60 });
    if (r.exitCode !== 0) throw new Error(`git credential setup failed (${r.exitCode}): ${r.output.trim()}`);
  }

  private async verifyWorkspace(): Promise<void> {
    const probe = await this.guest(`test -d ${shq(this.workspace)}/.git`, { cwd: "/", timeoutSecs: 30 });
    if (probe.exitCode !== 0) throw new Error(`workspacePath ${this.workspace} is not a git repository — the template must contain the checkout`);
  }

  private async configureGitIdentity(): Promise<void> {
    const name = this.spec.gitIdentity?.name ?? "anchor";
    const email = this.spec.gitIdentity?.email ?? "anchor@localhost";
    const r = await this.guest(`git config --global user.name ${shq(name)} && git config --global user.email ${shq(email)}`, { cwd: "/", timeoutSecs: 60 });
    if (r.exitCode !== 0) throw new Error(`git identity setup failed: ${r.output.trim()}`);
  }

  private async cloneRepo(): Promise<void> {
    await this.guest(`mkdir -p ${shq(this.workspace)}`, { cwd: "/", timeoutSecs: 60 });
    await this.configureGitIdentity();
    if (!this.spec.repoUrl) {
      const init = await this.guest("git init -q -b main", { cwd: this.workspace, timeoutSecs: 60 });
      if (init.exitCode !== 0) throw new Error(`git init failed: ${init.output.trim()}`);
      return;
    }
    const clone = await this.guest(`git clone -q ${shq(this.spec.repoUrl)} ${shq(this.workspace)}`, { cwd: "/", timeoutSecs: 600 });
    if (clone.exitCode !== 0) throw new Error(`git clone failed (${clone.exitCode}): ${clone.output.trim()}`);
    if (this.spec.ref) {
      const checkout = await this.guest(`git checkout -q ${shq(this.spec.ref)}`, { cwd: this.workspace, timeoutSecs: 120 });
      if (checkout.exitCode !== 0) throw new Error(`git checkout ${this.spec.ref} failed: ${checkout.output.trim()}`);
    }
  }
}

function toResult(reply: MachineResult): ExecResult {
  return {
    exitCode: reply.exitCode,
    stdout: reply.stdout,
    stderr: reply.stderr,
    output: reply.stdout + reply.stderr,
    timedOut: reply.timedOut,
    durationMs: reply.durationMs,
  };
}

function unknownResult(message: string, startedAt?: number): ExecResult {
  return {
    exitCode: -1,
    stdout: "",
    stderr: message,
    output: message,
    timedOut: false,
    durationMs: startedAt ? Date.now() - startedAt : 0,
    failure: { kind: "transport", completion: "unknown", message },
  };
}

/** The host of an https repo URL — credentials apply there; ssh/other → undefined. */
function httpsHost(repoUrl: string | undefined): string | undefined {
  if (!repoUrl) return undefined;
  try {
    const url = new URL(repoUrl);
    return url.protocol === "https:" ? url.host : undefined;
  } catch {
    return undefined;
  }
}
