/**
 * A small client for a Stathmos daemon's HTTP API (`stathmosd`): machines, exec, files, and
 * long-running processes over a WebSocket. No dependencies: fetch and Node's global WebSocket.
 */

export interface MachineRecord {
  id: string;
  template: string;
  vcpus: number;
  memory_mib: number;
  disk_mib: number | null;
  status: "running" | "paused" | "stopped";
  created_at: number;
  /** How long the last start or wake took inside the daemon. */
  last_start_ms: number | null;
  /** It has a workspace disk of its own at /home/user, kept across a rebase. */
  workspace?: boolean;
  /** Which build of its template its system disk came from. */
  template_build?: string | null;
}

export interface TemplateRecord {
  name: string;
  disk_mib: number;
  snapshots: string[];
  /** This build of the template: changes each time it is built again. */
  build: string | null;
  /** Machines made from it get a workspace disk that a rebase keeps. */
  home_disk: boolean;
}

export interface CreateMachine {
  id?: string;
  template?: string;
  vcpus?: number;
  memory_mib?: number;
  disk_mib?: number;
}

export interface ExecRequest {
  cmd: string;
  cwd?: string;
  env?: Record<string, string>;
  timeout_secs?: number;
  /** Answer with a job id if still running after this many seconds; the command keeps running. */
  background_after_secs?: number;
}

export interface ExecReply {
  exit_code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  duration_ms: number;
}

/** A command that outlived its request: still running, or its result (handed over once). */
export type JobState =
  | { status: "running"; started_ms_ago: number }
  | { status: "done"; result: ExecReply }
  | { status: "failed"; error: string };

/** What the agent sends on a process stream. Bytes are base64. */
export type ProcessFrame =
  | { t: "stdout"; data: string }
  | { t: "stderr"; data: string }
  | { t: "exit"; code: number; signal: string | null; timed_out: boolean }
  | { t: "error"; message: string };

/** What the client sends on a process stream. */
export type ProcessInput =
  | { t: "stdin"; data: string }
  | { t: "stdin_end" }
  | { t: "signal"; signal: "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP" };

export class StathmosError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "StathmosError";
  }
}

export class StathmosClient {
  private readonly base: string;

  constructor(
    url: string,
    private readonly token?: string,
  ) {
    this.base = url.replace(/\/+$/, "");
  }

  health(): Promise<{ ok: boolean; version: string }> {
    return this.json("GET", "/v1/health");
  }

  createMachine(body: CreateMachine): Promise<MachineRecord> {
    return this.json("POST", "/v1/machines", body);
  }

  getMachine(id: string): Promise<MachineRecord> {
    return this.json("GET", `/v1/machines/${id}`);
  }

  listMachines(): Promise<MachineRecord[]> {
    return this.json("GET", "/v1/machines");
  }

  listTemplates(): Promise<TemplateRecord[]> {
    return this.json("GET", "/v1/templates");
  }

  /**
   * Moves a machine onto the current build of its template (or of `template`): a new system disk,
   * the same workspace disk. Running processes end; files in /home/user stay.
   */
  rebase(id: string, options: { template?: string; force?: boolean } = {}): Promise<MachineRecord> {
    return this.json("POST", `/v1/machines/${id}/rebase`, options);
  }

  async deleteMachine(id: string): Promise<void> {
    await this.request("DELETE", `/v1/machines/${id}`);
  }

  /**
   * Saves memory to disk and stops the machine; the next call wakes it. Refused (409) while a
   * command runs, unless `force`, which cuts it off.
   */
  pause(id: string, opts: { force?: boolean } = {}): Promise<MachineRecord> {
    return this.json("POST", `/v1/machines/${id}/pause${opts.force ? "?force=true" : ""}`);
  }

  resume(id: string): Promise<MachineRecord> {
    return this.json("POST", `/v1/machines/${id}/resume`);
  }

  exec(id: string, body: ExecRequest): Promise<ExecReply> {
    return this.json("POST", `/v1/machines/${id}/exec`, body);
  }

  /** Like exec, but a command still running after `background_after_secs` comes back as a job. */
  execOrJob(id: string, body: ExecRequest): Promise<ExecReply | { background: { job_id: string } }> {
    return this.json("POST", `/v1/machines/${id}/exec`, body);
  }

  job(id: string, job: string): Promise<JobState> {
    return this.json("GET", `/v1/machines/${id}/jobs/${job}`);
  }

  async killJob(id: string, job: string): Promise<boolean> {
    return (await this.json<{ killed: boolean }>("DELETE", `/v1/machines/${id}/jobs/${job}`)).killed;
  }

  async runningJobs(id: string): Promise<string[]> {
    return (await this.json<{ running: string[] }>("GET", `/v1/machines/${id}/jobs`)).running;
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const response = await this.request("GET", `/v1/machines/${id}/files?path=${encodeURIComponent(path)}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async writeFile(id: string, path: string, data: Uint8Array | string, mode?: number): Promise<void> {
    const query = `path=${encodeURIComponent(path)}${mode === undefined ? "" : `&mode=${mode}`}`;
    const body = typeof data === "string" ? new TextEncoder().encode(data) : data;
    await this.request("PUT", `/v1/machines/${id}/files?${query}`, body);
  }

  /** Opens a process stream. The first message is the command; frames arrive as JSON text. */
  openProcess(id: string, command: ExecRequest): WebSocket {
    const url = new URL(`${this.base}/v1/machines/${id}/process`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.token) url.searchParams.set("access_token", this.token);
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => socket.send(JSON.stringify(command)), { once: true });
    return socket;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body === undefined ? undefined : JSON.stringify(body));
    return (await response.json()) as T;
  }

  private async request(method: string, path: string, body?: string | Uint8Array): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (typeof body === "string") headers["content-type"] = "application/json";
    // A Uint8Array is a valid fetch body; TypeScript's lib types are narrower than Node's fetch.
    const init: RequestInit = { method, headers, body: body as BodyInit | undefined };
    const response = await fetch(`${this.base}${path}`, init);
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const parsed = (await response.json()) as { error?: string };
        if (parsed.error) message = parsed.error;
      } catch {
        /* not JSON: keep the status line */
      }
      throw new StathmosError(`stathmos ${method} ${path}: ${message}`, response.status);
    }
    return response;
  }
}
