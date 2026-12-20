/**
 * StathmosSandbox — the `Sandbox` interface on Stathmos machines: Firecracker microVMs that stay
 * for weeks, pause to disk when idle, and wake on the next call (a `stathmosd` daemon).
 *
 *   - lifecycle: create (from a template snapshot, about a second) → exec → destroy, or pause
 *     when the sandbox is retained; adopt wakes the same machine with its memory intact
 *   - commands go straight to the daemon, which holds the call open as long as the command runs;
 *     with `backgroundAfterSecs` a long one comes back as a daemon job (no polling the machine)
 *   - processes stream over a WebSocket; stdin, signals and exit codes are real
 *   - checkpoints are plain git commits, like the other backends
 */
import { randomUUID } from "node:crypto";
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
import { StathmosClient, StathmosError, type ExecReply, type ProcessFrame, type ProcessInput } from "./client.js";

export { StathmosClient, StathmosError } from "./client.js";
export type { MachineRecord, CreateMachine, ExecRequest, ExecReply, TemplateRecord } from "./client.js";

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
  const client = new StathmosClient(cfg.url, cfg.token);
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
      await client.pause(handle.id, { force: true });
    },
    release: async (handle) => {
      try {
        await client.deleteMachine(handle.id);
      } catch (err) {
        if (!(err instanceof StathmosError && err.status === 404)) throw err;
      }
    },
    probe: () => probeStathmos(client, cfg.url),
  };
}

export async function probeStathmos(client: StathmosClient, url: string): Promise<ProviderHealth> {
  try {
    const health = await client.health();
    const machines = await client.listMachines().catch(() => undefined);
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

  private readonly client: StathmosClient;
  private readonly processes = new Map<string, ProcessHandle>();
  private started = false;
  private destroyed = false;

  constructor(
    private readonly spec: SandboxSpec,
    private readonly cfg: StathmosSandboxConfig,
  ) {
    this.id = spec.adopt ?? newSandboxId();
    this.workspace = spec.workspacePath ?? "/home/user/repo";
    this.client = new StathmosClient(cfg.url, cfg.token);
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.spec.localPath) throw new Error("the stathmos backend runs on another machine; localPath is not supported");
    if (this.spec.egress === "none") {
      throw new Error("the stathmos backend has no egress control yet — it declares egressControl: false");
    }
    if (this.spec.adopt) {
      try {
        await this.client.resume(this.id);
      } catch (err) {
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
    await this.client.createMachine({
      id: this.id,
      template: this.spec.image ?? this.cfg.template ?? "base",
      vcpus: this.cfg.vcpus,
      memory_mib: this.cfg.memoryMib,
      disk_mib: this.cfg.diskMib,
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
    const socket = this.client.openProcess(this.id, {
      cmd: [command, ...args].map(shq).join(" "),
      cwd: opts.cwd ?? this.workspace,
      env: { ...this.spec.env, ...opts.env },
      timeout_secs: clampTimeout(opts.timeoutSecs ?? 3600),
    });
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error(`process stream to ${this.id} failed`)), { once: true });
    });
    let finished: { exitCode: number; signal?: string; timedOut: boolean } | undefined;
    let resolveExit: (value: { exitCode: number; signal?: string; timedOut: boolean }) => void = () => {};
    const exit = new Promise<{ exitCode: number; signal?: string; timedOut: boolean }>((resolve) => (resolveExit = resolve));
    const finish = (result: { exitCode: number; signal?: string; timedOut: boolean }) => {
      if (finished) return;
      finished = result;
      stdout.close();
      stderr.close();
      this.processes.delete(id);
      opts.signal?.removeEventListener("abort", abort);
      resolveExit(result);
    };
    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as ProcessFrame;
      if (frame.t === "stdout") stdout.push(Buffer.from(frame.data, "base64"));
      else if (frame.t === "stderr") stderr.push(Buffer.from(frame.data, "base64"));
      else if (frame.t === "exit") finish({ exitCode: frame.code, ...(frame.signal ? { signal: frame.signal } : {}), timedOut: frame.timed_out });
      else if (frame.t === "error") {
        stderr.push(Buffer.from(frame.message));
        finish({ exitCode: -1, timedOut: false });
      }
    });
    // A stream that closes without an exit frame lost its process: report a failed exit.
    socket.addEventListener("close", () => finish({ exitCode: -1, timedOut: false }));
    const send = async (input: ProcessInput) => {
      await opened;
      if (!finished) socket.send(JSON.stringify(input));
    };
    const kill = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
      if (finished) return false;
      await send({ t: "signal", signal });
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
      write: (data) => send({ t: "stdin", data: Buffer.from(typeof data === "string" ? data : data).toString("base64") }),
      endInput: () => send({ t: "stdin_end" }),
      wait: () => exit,
      kill,
    };
    this.processes.set(id, handle);
    await opened;
    return handle;
  }

  async pollJob(jobId: string, meta?: { startedAt?: number; timeoutSecs?: number }): Promise<ExecResult | undefined> {
    this.assertUsable();
    try {
      const state = await this.client.job(this.id, jobId);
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
    return this.client.killJob(this.id, jobId);
  }

  async killAllJobs(): Promise<number> {
    this.assertUsable();
    let killed = 0;
    for (const job of await this.client.runningJobs(this.id)) if (await this.client.killJob(this.id, job)) killed++;
    return killed;
  }

  async checkpoint(message: string, opts?: { push?: string }): Promise<Checkpoint> {
    this.assertUsable();
    return checkpointVia(this.gitAccess(), message, opts ?? {});
  }

  async hasChangesFrom(ref: string): Promise<boolean> {
    this.assertUsable();
    return hasChangesFromVia(this.gitAccess(), ref);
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
      await this.client.deleteMachine(this.id);
    } catch (err) {
      if (!(err instanceof StathmosError && err.status === 404)) throw err;
    }
  }

  // --- internals -----------------------------------------------------------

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
      const reply = await this.client.execOrJob(this.id, {
        cmd: command,
        cwd,
        env,
        timeout_secs: timeoutSecs,
        ...(opts.backgroundAfterSecs !== undefined ? { background_after_secs: opts.backgroundAfterSecs } : {}),
      });
      if ("background" in reply) {
        // A detached job lives in the daemon, which keeps the machine awake while it runs.
        this.spec.retain = true;
        const after = opts.backgroundAfterSecs ?? 0;
        return {
          exitCode: -1,
          stdout: "",
          stderr: "",
          output: `Command still running after ${after}s; moved to the background (${reply.background.job_id}).`,
          timedOut: false,
          durationMs: Date.now() - started,
          background: { jobId: reply.background.job_id },
        };
      }
      return toResult(reply);
    } catch (err) {
      if (err instanceof StathmosError && err.status === 404) throw new SandboxGoneError(`sandbox ${this.id} no longer exists`, this.id);
      return unknownResult(`Execution request failed; command completion is unknown: ${err instanceof Error ? err.message : String(err)}`, started);
    }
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
    await this.client.writeFile(this.id, "/etc/git-credentials", creds, 0o600);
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

function toResult(reply: ExecReply): ExecResult {
  return {
    exitCode: reply.exit_code,
    stdout: reply.stdout,
    stderr: reply.stderr,
    output: reply.stdout + reply.stderr,
    timedOut: reply.timed_out,
    durationMs: reply.duration_ms,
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
