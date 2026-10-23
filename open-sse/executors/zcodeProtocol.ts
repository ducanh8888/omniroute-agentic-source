import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { shouldUseShellForCommand } from "@/shared/services/cliRuntime";

const MAX_LINE_BYTES = 32 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

export interface ZcodeAppServerClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * Handles JSON-RPC requests the app-server sends to its client (the host).
   * Returning a value replies with a result; throwing replies with an error.
   */
  onServerRequest?: (method: string, params: JsonRecord) => Promise<unknown> | unknown;
}

export interface ZcodeClientLike {
  start(): Promise<void>;
  call(method: string, params?: JsonRecord, timeoutMs?: number): Promise<unknown>;
  close(): Promise<void>;
  /** attemptId of the app-server's storage startup, when observed. */
  readonly startupAttemptId?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Whether spawn() must go through the shell to launch `command`.
 *
 * On win32, npm installs global CLI wrappers (e.g. the `zcode`/ZCODE_BIN
 * shim) as `.cmd`/`.bat` files. Since Node's CVE-2024-27980 fix, `spawn()`
 * refuses to launch a `.cmd`/`.bat` target without `shell: true`, throwing
 * ENOENT/EINVAL instead (#13963, same class of bug as #8590/Qoder). The
 * bundled ZCODE_SERVER_NODE runtime path spawns a bare `node`/`node.exe`
 * binary (no `.cmd`/`.bat` extension) and must keep `shell: false` even on
 * win32 — `shouldUseShellForCommand()` already encodes that extension check.
 */
export function shouldUseShellForZcodeCommand(command: string): boolean {
  return shouldUseShellForCommand(command);
}

function errorFromPayload(payload: unknown, fallback: string): Error {
  if (payload && typeof payload === "object") {
    const record = payload as JsonRecord;
    const message = typeof record.message === "string" ? record.message : fallback;
    const error = new Error(message);
    if (typeof record.code === "string" || typeof record.code === "number") {
      Object.assign(error, { code: record.code });
    }
    if (record.data !== undefined) Object.assign(error, { data: record.data });
    return error;
  }
  return new Error(fallback);
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

/**
 * Local stdio client for the ZCode app-server. Current app-server builds
 * (ZCode Protocol v1, CLI 0.16.x) speak newline-delimited JSON-RPC: client
 * requests carry `{id, method, params}`, responses `{id, result}` or
 * `{id, error}`, and the server also sends notifications (`{method, params}`)
 * plus its own requests to the host (`{id, method, params}`), which must be
 * answered via `onServerRequest`.
 */
export class ZcodeAppServerClient implements ZcodeClientLike {
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onServerRequest?: ZcodeAppServerClientOptions["onServerRequest"];
  private child?: ChildProcessWithoutNullStreams;
  private lineBuffer = "";
  private ready = false;
  private startPromise?: Promise<void>;
  private nextRequestId = 1;
  private attemptId?: string;
  private readonly pending = new Map<string, PendingRequest>();

  get startupAttemptId(): string | undefined {
    return this.attemptId;
  }

  constructor(options: ZcodeAppServerClientOptions) {
    this.command = options.command;
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.env = options.env;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.onServerRequest = options.onServerRequest;
  }

  async start(): Promise<void> {
    if (this.ready) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env ? { ...process.env, ...this.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
        // shell:true on win32 for a .cmd/.bat ZCode shim — see #13963/#8590.
        shell: shouldUseShellForZcodeCommand(this.command),
        windowsHide: true,
      });
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    this.child = child;
    this.lineBuffer = "";
    this.ready = false;
    child.stdin.on("error", () => {
      // EPIPE is expected when timeout/abort closes an already-exited runtime.
    });
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      // ZCode stderr is intentionally not forwarded: it can contain provider
      // diagnostics or credentials from the user's local runtime. Opt in for
      // local debugging only.
      if (process.env.ZCODE_DEBUG_STDERR === "1") process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      this.rejectPending(error);
    });
    child.on("exit", (code, signal) => {
      const error = new Error(`ZCode app-server exited: ${code ?? signal ?? "unknown"}`);
      this.ready = false;
      this.rejectPending(error);
      if (this.child === child) this.child = undefined;
    });

    // The new app-server boots asynchronously (SQLite startup) but answers
    // JSON-RPC immediately; poll runtime/capabilities until it responds.
    const deadline = Date.now() + Math.max(1, this.startupTimeoutMs);
    let lastError: Error | undefined;
    while (Date.now() <= deadline) {
      if (!this.child) throw lastError ?? new Error("ZCode app-server exited during startup");
      try {
        await this.call("runtime/capabilities", {}, Math.min(1500, Math.max(250, deadline - Date.now())));
        this.ready = true;
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!this.child) throw lastError;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
        });
      }
    }
    await this.disposeChild(child);
    throw lastError ?? new Error("ZCode app-server startup timed out");
  }

  private onStdout(chunk: Buffer): void {
    this.lineBuffer += chunk.toString("utf8");
    if (this.lineBuffer.length > MAX_LINE_BYTES && !this.lineBuffer.includes("\n")) {
      this.rejectPending(new Error("ZCode app-server emitted an oversized line"));
      this.lineBuffer = "";
      return;
    }
    let newline = this.lineBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.lineBuffer.slice(0, newline).trim();
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.lineBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: JsonRecord;
    try {
      message = JSON.parse(line) as JsonRecord;
    } catch {
      return; // Non-JSON output (banners etc.) is ignored.
    }
    if (message.method === "startup/storageState" && !this.attemptId) {
      const params = asRecord(message.params);
      if (typeof params.attemptId === "string") this.attemptId = params.attemptId;
    }
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : undefined;
    if (id !== undefined && id !== null && method) {
      void this.handleServerRequest(id, method, asRecord(message.params));
      return;
    }
    if (id === undefined || id === null) return; // Notification.
    const key = String(id);
    const pending = this.pending.get(key);
    if (!pending) return;
    this.pending.delete(key);
    clearTimeout(pending.timer);
    if (message.error !== undefined) {
      pending.reject(errorFromPayload(message.error, `ZCode RPC ${key} failed`));
      return;
    }
    pending.resolve(message.result);
  }

  private async handleServerRequest(id: unknown, method: string, params: JsonRecord): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      const result = this.onServerRequest ? await this.onServerRequest(method, params) : {};
      child.stdin.write(`${JSON.stringify({ id, result: result ?? {} })}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      child.stdin.write(`${JSON.stringify({ id, error: { code: -32603, message } })}\n`);
    }
  }

  async call(method: string, params?: JsonRecord, timeoutMs?: number): Promise<unknown> {
    if (!this.child) throw new Error("ZCode app-server is not started");
    const child = this.child;
    const requestId = `c${this.nextRequestId++}`;
    const timeout = timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`ZCode RPC request timed out: ${method}`));
      }, timeout);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id: requestId, method, params: params ?? {} })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.ready = false;
    this.child = undefined;
    this.rejectPending(new Error("ZCode app-server closed"));
    if (child) await this.disposeChild(child);
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private async disposeChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      child.stdin.end();
    } catch {
      // The process may already have closed stdin.
    }
    if (!child.killed) child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
}
