import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { ZCODE_MODELS } from "../config/providers/registry/zcode/index.ts";
import { BaseExecutor, type ExecuteInput, type ExecutorExecuteResult, type ProviderCredentials } from "./base.ts";
import { ZcodeAppServerClient, type ZcodeClientLike } from "./zcodeProtocol.ts";
import { buildErrorBody, errorResponse, sanitizeErrorMessage } from "../utils/error.ts";

const ZCODE_URL = "zcode://app-server/stdio";
const DEFAULT_PROVIDER_ID = "account:zai-start-plan";
const DEFAULT_TURN_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 400;
const TERMINAL_STATUSES = new Set(["completed", "idle"]);
const CREDENTIAL_PREFIX = "enc:v1:";

type JsonRecord = Record<string, unknown>;
type OpenAIMsg = { role?: string; content?: unknown };

/**
 * Router-side model ids (e.g. glm-5.3-flash) are the lowercase API ids; the
 * app-server provider registry keys models by display id (GLM-5.3-Flash).
 */
function toProtocolModelId(modelId: string): string {
  return modelId
    .split("-")
    .map((part, index) => {
      if (/^\d/.test(part)) return part;
      if (index === 0 && part.toLowerCase() === "glm") return "GLM";
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join("-");
}

const ZCODE_MODEL_ALLOWLIST = new Map(ZCODE_MODELS.map((model) => [model.id, toProtocolModelId(model.id)]));

export interface ZcodeExecutorOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  providerId?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
  clientFactory?: () => ZcodeClientLike;
}

type ZcodeCommand = { command: string; args: string[] };
type ZcodeModelResolution = { ok: true; model: string; protocolModel: string } | { ok: false; error: string };

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const record = asRecord(part);
      if (record.type === "text" || record.type === "input_text" || record.type === "output_text") {
        return typeof record.text === "string" ? record.text : "";
      }
      return "";
    })
    .join("");
}

/** Convert an OpenAI conversation into one explicit ZCode coding turn. */
export function buildZcodePrompt(messages: OpenAIMsg[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const text = textFromContent(message.content).trim();
    if (!text) continue;
    const role = String(message.role || "user");
    const label = role === "system" ? "System" : role === "assistant" ? "Assistant" : "User";
    parts.push(`[${label}]\n${text}`);
  }
  return parts.join("\n\n") || "(empty)";
}

export function resolveZcodeModel(model: unknown): ZcodeModelResolution {
  const requested = typeof model === "string" ? model.trim() : "";
  if (!requested) {
    const [id, protocolModel] = [...ZCODE_MODEL_ALLOWLIST.entries()][0] ?? ["glm-5.3-flash", "GLM-5.3-Flash"];
    return { ok: true, model: id, protocolModel };
  }
  if (requested.startsWith("-")) {
    return { ok: false, error: `Invalid ZCode model "${requested}": model must not start with "-".` };
  }
  const normalized = requested.startsWith("zcode/")
    ? requested.slice("zcode/".length)
    : requested;
  const protocolModel = ZCODE_MODEL_ALLOWLIST.get(normalized);
  if (!protocolModel) {
    return {
      ok: false,
      error: `Unknown ZCode model "${requested}". Supported models: ${[...ZCODE_MODEL_ALLOWLIST.keys()].join(", ")}.`,
    };
  }
  return { ok: true, model: normalized, protocolModel };
}

function parseArgs(raw: string | undefined): string[] {
  if (!raw) return ["app-server"];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length > 16 || !parsed.every((arg) => typeof arg === "string" && arg.length <= 4096)) {
    throw new Error("ZCODE_ARGS must be a JSON array of at most 16 strings");
  }
  return parsed as string[];
}

function defaultCommand(): ZcodeCommand {
  const runtimeRoot = process.env.ZCODE_SERVER_RUNTIME_ROOT || join(homedir(), ".zcode", "server");
  const serverNode = process.env.ZCODE_SERVER_NODE || join(runtimeRoot, "node");
  const serverEntry = process.env.ZCODE_SERVER_ENTRY || join(runtimeRoot, "zcode-server.cjs");
  if (existsSync(serverNode) && existsSync(serverEntry)) {
    return { command: serverNode, args: [serverEntry] };
  }
  return { command: process.env.ZCODE_BIN || "zcode", args: parseArgs(process.env.ZCODE_ARGS) };
}

function zcodeDataBase(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.ZCODE_DATA_BASE_DIR?.trim();
  return fromEnv || join(homedir(), ".zcode");
}

function resolveCredentialSecret(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.ZCODE_CREDENTIAL_SECRET?.trim();
  if (fromEnv) return fromEnv;
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // Fall through to the platform default.
  }
  return `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
}

/** Decrypt one `enc:v1:<iv>.<tag>.<ciphertext>` value (AES-256-GCM, key = sha256(secret)). */
export function decryptZcodeCredentialValue(value: string, secret: string): string {
  if (!value.startsWith(CREDENTIAL_PREFIX)) return value;
  const [ivPart, tagPart, dataPart] = value.slice(CREDENTIAL_PREFIX.length).split(".");
  if (!ivPart || !tagPart || !dataPart) throw new Error("Invalid ZCode credential ciphertext format");
  const key = createHash("sha256").update(secret).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64url")), decipher.final()]).toString("utf8");
}

/**
 * The ZCode OAuth session JWT (`zcodejwttoken`) is what the coding-plan
 * gateway accepts as Authorization/x-api-key. It lives in the local ZCode
 * credential store, encrypted at rest; OmniRoute only reads it in memory.
 */
export function readZcodeSessionJwt(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = join(zcodeDataBase(env), "v2", "credentials.json");
  try {
    const parsed = asRecord(JSON.parse(readFileSync(path, "utf8")));
    const raw = parsed["zcodejwttoken"];
    if (typeof raw !== "string" || !raw) return undefined;
    const jwt = decryptZcodeCredentialValue(raw, resolveCredentialSecret(env)).trim();
    return jwt || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The app-server validates a pushed account config against the built-in
 * manifest revision string it computed for itself. That string hashes a
 * canonical re-serialization whose ordering depends on the running JS engine,
 * so it cannot be recomputed from the manifest on disk — the app-server itself
 * publishes it in its startup log (`zcode_protocol.provider_registry.ready` →
 * `context.accountRevision`). Read it back from the log of the instance we
 * spawned, correlated by the storage attemptId it reported over the protocol.
 */
export function readZcodeBuiltinRevisionFromLogs(options: {
  dataBase: string;
  attemptId?: string;
  startedAtMs: number;
}): string | undefined {
  const logDir = join(options.dataBase, "cli", "log");
  let files: string[];
  try {
    files = readdirSync(logDir)
      .filter((name) => /^zcode-.*\.jsonl$/.test(name))
      .map((name) => join(logDir, name))
      .filter((path) => {
        try {
          return statSync(path).mtimeMs >= options.startedAtMs - 300_000;
        } catch {
          return false;
        }
      });
  } catch {
    return undefined;
  }

  let best: { revision: string; offset: number; file: string; tsMs: number } | undefined;
  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    let attemptOffset = -1;
    const readyCandidates: { revision: string; offset: number; tsMs: number }[] = [];
    let offset = 0;
    for (const line of content.split("\n")) {
      const lineOffset = offset;
      offset += line.length + 1;
      if (!line.trim()) continue;
      if (options.attemptId && attemptOffset < 0 && line.includes(`"attemptId":"${options.attemptId}"`)) {
        attemptOffset = lineOffset;
      }
      if (!line.includes("provider_registry.ready")) continue;
      try {
        const parsed = JSON.parse(line) as JsonRecord;
        if (parsed.event !== "zcode_protocol.provider_registry.ready") continue;
        const context = asRecord(parsed.context);
        const revision = extractBuiltinRevisionFromAccountRevision(context.accountRevision);
        if (!revision) continue;
        const tsMs = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
        readyCandidates.push({ revision, offset: lineOffset, tsMs: Number.isFinite(tsMs) ? tsMs : 0 });
      } catch {
        // Ignore malformed lines.
      }
    }
    let candidate:
      | { revision: string; offset: number; tsMs: number }
      | undefined;
    if (attemptOffset >= 0) {
      candidate = readyCandidates.find((item) => item.offset > attemptOffset);
    }
    if (!candidate) {
      const fresh = readyCandidates.filter((item) => item.tsMs >= options.startedAtMs - 30_000);
      candidate = fresh[fresh.length - 1];
    }
    if (candidate && (!best || candidate.tsMs >= best.tsMs)) {
      best = { ...candidate, file };
    }
  }
  return best?.revision;
}

function extractBuiltinRevisionFromAccountRevision(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("account:")) return undefined;
  try {
    const parsed: unknown = JSON.parse(value.slice("account:".length));
    if (!Array.isArray(parsed)) return undefined;
    const revision = parsed[0];
    return typeof revision === "string" && revision.startsWith("zcode-builtin:") ? revision : undefined;
  } catch {
    return undefined;
  }
}

function extractSessionId(value: unknown): string | undefined {
  const root = asRecord(value);
  const nested = asRecord(root.session);
  const sessionId = nested.sessionId ?? root.sessionId;
  return typeof sessionId === "string" && sessionId.trim() ? sessionId : undefined;
}

function extractStatus(value: unknown): string | undefined {
  const root = asRecord(value);
  const nested = asRecord(root.session);
  const status = nested.status ?? root.status;
  return typeof status === "string" ? status : undefined;
}

function extractTextFromMessage(value: unknown): { role?: string; text: string } {
  const message = asRecord(value);
  const info = asRecord(message.info);
  const role = typeof info.role === "string" ? info.role : typeof message.role === "string" ? message.role : undefined;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const text = parts
    .map((part) => {
      const record = asRecord(part);
      if (record.type === "text" && typeof record.text === "string") return record.text;
      return "";
    })
    .join("");
  return { role, text };
}

function extractAssistantText(value: unknown): string {
  const root = asRecord(value);
  const messages = Array.isArray(root.messages) ? root.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = extractTextFromMessage(messages[i]);
    if (message.text && (!message.role || message.role === "assistant")) return message.text;
  }
  const nestedMessage = extractTextFromMessage(root.message);
  if (nestedMessage.text) return nestedMessage.text;
  for (const candidate of [root.content, root.text, root.output_text]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}

function extractErrorMessage(value: unknown): string {
  const root = asRecord(value);
  const nested = asRecord(root.error);
  for (const candidate of [nested.message, root.message, root.reason]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "ZCode app-server returned an error";
}

function makeWorkspace(cwd: string): JsonRecord {
  return { workspacePath: cwd, workspaceKey: cwd };
}

function abortError(): Error {
  return new Error("ZCode request aborted");
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw abortError();
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<T>((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) throw abortError();
    return;
  }
  await raceAbort(new Promise<void>((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  }), signal);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function completionResponse(model: string, prompt: string, content: string): Response {
  const promptTokens = estimateTokens(prompt);
  const completionTokens = estimateTokens(content);
  return new Response(JSON.stringify({
    id: `chatcmpl-zcode-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      estimated: true,
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function sseResponse(model: string, content: string): Response {
  const id = `chatcmpl-zcode-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunks = [
    { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}

function sseErrorResponse(status: number, message: string): Response {
  const body = `data: ${JSON.stringify(buildErrorBody(status, message))}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}

export class ZcodeExecutor extends BaseExecutor {
  private readonly options: ZcodeExecutorOptions;

  constructor(options: ZcodeExecutorOptions = {}) {
    super("zcode", { id: "zcode", baseUrl: ZCODE_URL, format: "openai" });
    this.options = options;
  }

  buildUrl(): string {
    return ZCODE_URL;
  }

  transformRequest(): null {
    return null;
  }

  async execute(input: ExecuteInput): Promise<ExecutorExecuteResult> {
    const resolution = resolveZcodeModel(input.model);
    if (!resolution.ok) {
      const message = "error" in resolution ? resolution.error : "Invalid ZCode model";
      return input.stream ? sseErrorResponse(400, message) : errorResponse(400, message);
    }

    const body = asRecord(input.body);
    const messages = Array.isArray(body.messages) ? body.messages as OpenAIMsg[] : [];
    const prompt = buildZcodePrompt(messages);
    input.log?.info?.("ZCODE", `local app-server turn started model=${resolution.protocolModel}`);

    try {
      const content = await this.runTurn(resolution.protocolModel, prompt, input.signal, input.log);
      const response = input.stream
        ? sseResponse(resolution.model, content)
        : completionResponse(resolution.model, prompt, content);
      return {
        response,
        url: ZCODE_URL,
        headers: {},
        transformedBody: { model: resolution.protocolModel, promptLength: prompt.length, buffered: true },
        transport: "local-zcode-app-server",
      };
    } catch (error) {
      const message = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
      input.log?.warn?.("ZCODE", message);
      return input.stream ? sseErrorResponse(502, message) : errorResponse(502, message);
    }
  }

  private providerId(): string {
    return this.options.providerId || process.env.ZCODE_PROVIDER_ID || DEFAULT_PROVIDER_ID;
  }

  private thoughtLevel(): string {
    return process.env.ZCODE_THOUGHT_LEVEL?.trim() || "low";
  }

  private handleServerRequest(method: string, params: JsonRecord, log: ExecuteInput["log"]): unknown {
    switch (method) {
      case "session/requestRuntimePreferences":
        return {
          nativeSearchEnhancementsEnabled: false,
          subagentRuntimeConfigEnabled: false,
          memoryEnabled: false,
          askUserQuestionAutoResolutionEnabled: true,
          modelContextBudgetStrategy: "preflight-v1",
        };
      case "interaction/requestProviderRuntimeHeaders": {
        const jwt = readZcodeSessionJwt();
        if (!jwt) {
          log?.warn?.("ZCODE", "ZCode credentials unavailable for provider runtime headers");
          return { headersApplied: false, errorMessage: "zcode credentials unavailable" };
        }
        return { headersApplied: true, requestAuth: { apiKey: jwt } };
      }
      case "interaction/requestPermission":
        return { behavior: "allow" };
      default:
        log?.debug?.("ZCODE", `unhandled app-server request ${method}`);
        return {};
    }
  }

  private createClient(log: ExecuteInput["log"]): ZcodeClientLike {
    if (this.options.clientFactory) return this.options.clientFactory();
    const command = this.options.command || process.env.ZCODE_SERVER_NODE || defaultCommand().command;
    const args = this.options.args || (process.env.ZCODE_SERVER_NODE
      ? [process.env.ZCODE_SERVER_ENTRY || join(process.env.ZCODE_SERVER_RUNTIME_ROOT || join(homedir(), ".zcode", "server"), "zcode-server.cjs")]
      : defaultCommand().args);
    return new ZcodeAppServerClient({
      command,
      args,
      cwd: this.options.cwd || process.env.ZCODE_CWD || process.cwd(),
      startupTimeoutMs: this.options.startupTimeoutMs ?? Number(process.env.ZCODE_STARTUP_TIMEOUT_MS || 10_000),
      requestTimeoutMs: this.options.requestTimeoutMs ?? Number(process.env.ZCODE_RPC_TIMEOUT_MS || 30_000),
      onServerRequest: (method, params) => this.handleServerRequest(method, params, log),
    });
  }

  private async runTurn(
    protocolModel: string,
    prompt: string,
    signal: AbortSignal | null | undefined,
    log: ExecuteInput["log"]
  ): Promise<string> {
    const client = this.createClient(log);
    const cwd = resolve(this.options.cwd || process.env.ZCODE_CWD || process.cwd());
    const workspace = makeWorkspace(cwd);
    const providerId = this.providerId();
    const turnTimeoutMs = this.options.turnTimeoutMs ?? Number(process.env.ZCODE_TURN_TIMEOUT_MS || DEFAULT_TURN_TIMEOUT_MS);
    const pollIntervalMs = this.options.pollIntervalMs ?? Number(process.env.ZCODE_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
    let sessionId: string | undefined;

    try {
      const startedAtMs = Date.now();
      await raceAbort(client.start(), signal);

      let builtinRevision = process.env.ZCODE_BUILTIN_REVISION?.trim() || undefined;
      if (!builtinRevision) {
        for (let attempt = 0; attempt < 5 && !builtinRevision; attempt += 1) {
          const logRevision = readZcodeBuiltinRevisionFromLogs({
            dataBase: zcodeDataBase(process.env),
            attemptId: client.startupAttemptId,
            startedAtMs,
          });
          if (logRevision) {
            builtinRevision = logRevision;
            break;
          }
          await delay(400, signal);
        }
      }
      if (!builtinRevision) {
        throw new Error("ZCode app-server built-in revision was not found in its startup logs");
      }
      const configResult = asRecord(await raceAbort(client.call("provider/updateAccountConfig", {
        revision: `omniroute-${Date.now()}`,
        basedOnZCodeBuiltinRevision: builtinRevision,
        providers: { [providerId]: { access: { type: "zhipu-account", entitled: true } } },
        states: { [providerId]: { availability: "available", entitled: true, current: true } },
      }), signal));
      if (configResult.status !== "received" && configResult.status !== "unchanged") {
        throw new Error(`ZCode account config rejected: ${JSON.stringify(configResult).slice(0, 200)}`);
      }

      const created = await raceAbort(client.call("session/create", {
        workspace,
        mode: "build",
        persistence: "immediate",
        model: { providerId, modelId: protocolModel, options: { reasoningLevel: this.thoughtLevel() } },
      }), signal);
      sessionId = extractSessionId(created);
      if (!sessionId) throw new Error("ZCode session/create returned no sessionId");

      // The turn-time model resolution re-reads the session selection; without
      // an explicit setModel the reasoning level chosen at create time is lost
      // and the first request fails with "Reasoning level is required".
      await raceAbort(client.call("session/setModel", {
        sessionId,
        model: { providerId, modelId: protocolModel, options: { reasoningLevel: this.thoughtLevel() } },
      }), signal);

      await raceAbort(client.call("session/send", {
        sessionId,
        inputId: randomUUID(),
        content: prompt,
      }), signal);

      const deadline = Date.now() + Math.max(1, turnTimeoutMs);
      while (Date.now() <= deadline) {
        if (signal?.aborted) throw abortError();
        await delay(Math.max(0, pollIntervalMs), signal);
        const state = await raceAbort(client.call("session/read", { sessionId }), signal);
        const text = extractAssistantText(state);
        const status = extractStatus(state);
        if (text && (status === undefined || TERMINAL_STATUSES.has(status))) return text;
        if (status === "error") throw new Error(extractErrorMessage(state));
      }
      throw new Error("ZCode turn timed out before an assistant response was available");
    } finally {
      if (sessionId && !signal?.aborted) {
        await client.call("session/close", { sessionId }).catch(() => undefined);
      }
      await client.close().catch((error) => log?.debug?.("ZCODE", `app-server close failed: ${sanitizeErrorMessage(error)}`));
    }
  }

  // Credentials are intentionally ignored: the local ZCode profile owns auth.
  override buildHeaders(_credentials: ProviderCredentials): Record<string, string> {
    return {};
  }
}
