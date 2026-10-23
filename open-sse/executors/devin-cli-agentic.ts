import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { BaseExecutor, type ExecuteInput } from "./base.ts";
import { DEVIN_MODEL_CATALOG } from "../config/providers/registry/devin/catalog.ts";
import { buildErrorBody, sanitizeErrorMessage } from "../utils/error.ts";
import {
  buildClaudeSseFrames,
  buildClaudeTextResponse,
  buildClaudeToolUseResponse,
} from "./devin-agentic/anthropicResponse.ts";
import { serializeAnthropicForDevin } from "./devin-agentic/serializer.ts";
import {
  claimsMissingToolAccess,
  extractBareSummaryEnvelope,
  isUnclosedSummaryEnvelope,
  parseDevinToolRequest,
} from "./devin-agentic/toolParser.ts";
import {
  asRecord,
  DevinAgenticBridgeError,
  estimateTokens,
  type DevinPrompt,
} from "./devin-agentic/types.ts";

type AcpMessage = {
  jsonrpc: "2.0";
  id?: number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

const ACP_PROTOCOL_VERSION = 1;
const MAX_ACP_OUTPUT_CHARS = 1024 * 1024;
const TRUSTED_DEVIN_BRIDGE_PROXY_URL = "http://network-guard:8080";
const REPAIRABLE_TOOL_ERRORS = new Set([
  "invalid_tool_json",
  "missing_tool_name",
  "unknown_tool",
  "invalid_tool_arguments",
  "multiple_tool_requests",
  "mixed_tool_narrative",
  "unexecuted_tool_intent",
  "bare_summary_envelope",
  "claimed_missing_tools",
  "plain_text_with_finish_tool",
]);
// The summarizer ACP agent drifts into <summary> reports or narration often enough
// that a single repair leaves agent loops stalled; each repair is a fresh ACP turn.
const MAX_REPAIR_ATTEMPTS = Math.min(
  5,
  Math.max(0, Number.parseInt(process.env.DEVIN_AGENTIC_MAX_REPAIRS ?? "3", 10) || 0)
);

function describesUnexecutedToolIntent(text: string): boolean {
  const action = "(?:read|inspect|examine|edit|fix|run|check|test|start)";
  const futureAction = new RegExp(
    `\\b(?:(?:next(?: immediate)?|immediate next)\\s+(?:task|step)|planned actions?)\\b[\\s\\S]{0,320}\\b${action}\\b`,
    "i"
  );
  return (
    futureAction.test(text) ||
    new RegExp(`\\b(?:i(?:'ll| will)|let me)\\b[^\\n.!?]{0,160}\\b${action}\\b`, "i").test(text) ||
    new RegExp(`\\bnext steps?\\s*:\\s*${action}\\b`, "i").test(text) ||
    new RegExp(`\\bnext immediate (?:task|step)\\s*:\\s*${action}\\b`, "i").test(text) ||
    new RegExp(`\\bplanned actions?\\s*:\\s*${action}\\b`, "i").test(text) ||
    new RegExp(`\\b(?:still|now)\\s+(?:need|needs|required)\\s+to\\s+${action}\\b`, "i").test(
      text
    ) ||
    /\btests?\s+(?:have|has|were|was)?\s*not\s+(?:yet\s+)?(?:been\s+)?run\b/i.test(text)
  );
}

// The summarizer agent's own instructions pull it toward a `<summary>` report. Framing the
// conversation as a finished "trace", with the output rules only before a 100k+ char body,
// produced a summary on 11/12 real agentRT turns (swe-2-max, 2026-10-09). Framing it as the
// live session and restating the output contract after the body produced 12/12 tool calls.
function framePromptForNoToolsSummarizer(promptText: string): string {
  return [
    "[Devin Tool-Calling Bridge]",
    "You are choosing the next step of a coding agent session that is live right now. You are not summarizing it.",
    "The client owns and executes the tools listed in the conversation; never execute or claim to execute a tool inside Devin.",
    "Use the client's paths as they appear in the conversation; /home/bridge is only the isolated Devin process home.",
    "",
    "[Live Conversation]",
    promptText,
    "",
    "[Your Output Now]",
    "This is the live session, not a finished one. Output exactly one of:",
    '1. If any client action is still needed: one <tool>{"name":"<tool from the catalog>","arguments":{...}}</tool> and nothing else.',
    "2. Only if the user's task is fully done: call the catalog's `finish` tool if it has one; otherwise a plain-text final answer.",
    "Never output <summary>, Markdown fences, a progress report, a plan, or a description of what you will do.",
  ].join("\n");
}

const CLAUDE_ENV_BLOCKLIST = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

function resolveDevinBin(): string {
  const envBin = process.env.CLI_DEVIN_AGENTIC_BIN?.trim() || process.env.CLI_DEVIN_BIN?.trim();
  if (envBin) return envBin;

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const winPath = path.join(localAppData, "devin", "cli", "bin", "devin.exe");
    if (fs.existsSync(winPath)) return winPath;
    return "devin.exe";
  }

  for (const candidate of [
    path.join(os.homedir(), ".local", "share", "devin", "bin", "devin"),
    path.join(os.homedir(), ".devin", "bin", "devin"),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "devin";
}

function rpc(method: string, params: unknown, id: number): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
}

export function assertLocalAcpUrl(url: string): void {
  if (url !== "devin://acp/stdio") {
    throw new DevinAgenticBridgeError(
      "devin-cli-agentic accepts only the local Devin ACP stdio upstream",
      "invalid_acp_upstream",
      500
    );
  }
}

// Accepts `/home/bridge` or any path with a `.sandbox` directory segment. Windows hosts
// hand in backslash paths (`C:\Users\...\.sandbox\home`), which used to fail closed
// unconditionally because the separator never matched (#12405).
export function isIsolatedDevinHome(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return normalized === "/home/bridge" || normalized.includes("/.sandbox/");
}

export function buildDevinChildEnv(
  _credentials: ExecuteInput["credentials"],
  source: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const home = source.DEVIN_AGENTIC_HOME?.trim() || "";
  if (!home || !path.isAbsolute(home) || !isIsolatedDevinHome(home)) {
    throw new DevinAgenticBridgeError(
      "DEVIN_AGENTIC_HOME must be an absolute path inside the bridge sandbox",
      "unsafe_devin_home",
      500
    );
  }

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    PATH: source.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: source.LANG || "C.UTF-8",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  if (source.LC_ALL) env.LC_ALL = source.LC_ALL;
  if (source.TERM) env.TERM = source.TERM;
  if (source.DEVIN_BRIDGE_MOCK_LOG === "/evidence/mock-acp.jsonl") {
    env.DEVIN_BRIDGE_MOCK_LOG = source.DEVIN_BRIDGE_MOCK_LOG;
  }
  if (source.DEVIN_BRIDGE_PROXY_URL === TRUSTED_DEVIN_BRIDGE_PROXY_URL) {
    env.HTTP_PROXY = TRUSTED_DEVIN_BRIDGE_PROXY_URL;
    env.HTTPS_PROXY = TRUSTED_DEVIN_BRIDGE_PROXY_URL;
  }

  for (const key of CLAUDE_ENV_BLOCKLIST) delete env[key];
  return env;
}

function errorBody(error: unknown) {
  const bridge = error instanceof DevinAgenticBridgeError ? error : null;
  const status = bridge?.status || 500;
  const message = bridge?.message || (error instanceof Error ? error.message : String(error));
  return buildErrorBody(status, sanitizeErrorMessage(message), undefined, {
    type: "devin_agentic_error",
    code: bridge?.code || "devin_agentic_error",
  });
}

export async function runAcpTurn(args: {
  devinBin: string;
  env: NodeJS.ProcessEnv;
  model: string;
  promptText: string;
  signal?: AbortSignal | null;
  log?: ExecuteInput["log"];
}) {
  const timeoutMs = Number(process.env.DEVIN_AGENTIC_ACP_TIMEOUT_MS || 120000);
  const child = spawn(args.devinBin, ["acp", "--agent-type", "summarizer"], {
    env: args.env,
    cwd: args.env.HOME,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });

  let nextId = 1;
  let buffer = "";
  let text = "";
  let phase: "initialize" | "session" | "prompt" = "initialize";
  let sessionId = "";
  let initializeRequestId = 0;
  let sessionRequestId = 0;
  let promptRequestId = 0;
  let settled = false;

  return await new Promise<string>((resolve, reject) => {
    const abortHandler = () => {
      finish(new DevinAgenticBridgeError("Devin ACP request was cancelled", "acp_cancelled", 499));
    };

    const finish = (err: Error | null, value = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", abortHandler);
      try {
        child.stdin.end();
      } catch {}
      if (!child.killed) child.kill("SIGTERM");
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(
        new DevinAgenticBridgeError(`Devin ACP timed out after ${timeoutMs}ms`, "acp_timeout", 504)
      );
    }, timeoutMs);
    timer.unref?.();

    const send = (method: string, params: unknown) => {
      const id = nextId++;
      child.stdin.write(rpc(method, params, id));
      return id;
    };

    if (args.signal?.aborted) return abortHandler();
    args.signal?.addEventListener("abort", abortHandler, { once: true });

    child.on("error", (err) => {
      const message =
        err.message.includes("ENOENT") || err.message.includes("not found")
          ? `Devin CLI not found: ${args.devinBin}. Install the official Devin CLI or set CLI_DEVIN_AGENTIC_BIN.`
          : `Devin CLI spawn error: ${err.message}`;
      finish(new DevinAgenticBridgeError(message, "spawn_failed", 502));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      args.log?.debug?.("DEVIN_AGENTIC", `stderr: ${chunk.toString("utf8").slice(0, 200)}`);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length + text.length > MAX_ACP_OUTPUT_CHARS) {
        finish(
          new DevinAgenticBridgeError(
            "Devin ACP output exceeded the bridge limit",
            "acp_output_too_large",
            502
          )
        );
        return;
      }
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;

        let msg: AcpMessage;
        try {
          msg = JSON.parse(line);
        } catch {
          finish(
            new DevinAgenticBridgeError(
              "Devin ACP emitted invalid JSON on stdout",
              "invalid_acp_frame",
              502
            )
          );
          return;
        }

        if (msg.error) {
          finish(
            new DevinAgenticBridgeError(
              `Devin ACP error ${msg.error.code}: ${msg.error.message}`,
              "acp_error",
              502
            )
          );
          return;
        }

        if (phase === "initialize" && msg.id === initializeRequestId && msg.result !== undefined) {
          const protocolVersion = Number(asRecord(msg.result).protocolVersion);
          if (protocolVersion !== ACP_PROTOCOL_VERSION) {
            finish(
              new DevinAgenticBridgeError(
                `Devin ACP negotiated unsupported protocol version: ${String(protocolVersion)}`,
                "unsupported_acp_version",
                502
              )
            );
            return;
          }
          phase = "session";
          sessionRequestId = send("session/new", {
            cwd: args.env.HOME,
            mcpServers: [],
            model: args.model || undefined,
          });
          continue;
        }

        if (phase === "session" && msg.id === sessionRequestId && msg.result !== undefined) {
          const sessionResult = asRecord(msg.result);
          sessionId = String(sessionResult.sessionId || "");
          if (!sessionId) {
            finish(
              new DevinAgenticBridgeError(
                "Devin ACP session/new returned no sessionId",
                "missing_session_id",
                502
              )
            );
            return;
          }

          phase = "prompt";
          promptRequestId = send("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: framePromptForNoToolsSummarizer(args.promptText) }],
          });
          continue;
        }

        if (msg.method === "session/update" || msg.method === "$/update") {
          const params = asRecord(msg.params);
          const updateSessionId = String(params.sessionId || "");
          if (updateSessionId && sessionId && updateSessionId !== sessionId) {
            finish(
              new DevinAgenticBridgeError(
                "Devin ACP update referenced a different session",
                "acp_session_mismatch",
                502
              )
            );
            return;
          }
          const update = asRecord(params.update);
          const kind = String(update.sessionUpdate || params.type || "");
          if (kind === "tool_call" || kind === "tool_call_update") {
            finish(
              new DevinAgenticBridgeError(
                "Devin attempted to execute a tool internally; Claude Code must own all tool execution",
                "devin_internal_tool_execution",
                502
              )
            );
            return;
          }
          if (kind === "agent_message_chunk") {
            text += extractText(update.content);
          } else if (
            kind === "message_delta" ||
            kind === "text_delta" ||
            kind === "content_delta"
          ) {
            text += String(params.content || params.delta || params.text || "");
          }
          continue;
        }

        if (phase === "prompt" && msg.id === promptRequestId && msg.result !== undefined) {
          const stopReason = String(asRecord(msg.result).stopReason || "");
          if (stopReason === "cancelled") {
            finish(
              new DevinAgenticBridgeError("Devin ACP cancelled the turn", "acp_cancelled", 502)
            );
            return;
          }
          const resultText =
            extractText(asRecord(msg.result).content) || extractText(asRecord(msg.result).message);
          const finalText = text || resultText;
          if (!finalText) {
            finish(
              new DevinAgenticBridgeError(
                `Devin ACP completed without model output (stopReason=${stopReason || "missing"})`,
                "empty_acp_output",
                502
              )
            );
            return;
          }
          finish(null, finalText);
          continue;
        }

        if (msg.id !== undefined && msg.id !== null && !msg.method) {
          finish(
            new DevinAgenticBridgeError(
              `Devin ACP returned an unexpected response id: ${String(msg.id)}`,
              "unexpected_acp_response",
              502
            )
          );
          return;
        }
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      if (code === 0 && text) finish(null, text);
      else
        finish(
          new DevinAgenticBridgeError(
            `Devin CLI exited before completing the turn with code ${code}`,
            "acp_early_exit",
            502
          )
        );
    });

    initializeRequestId = send("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: "omniroute-devin-cli-agentic", version: "1.0" },
      clientCapabilities: {},
    });
  });
}

function assertKnownDevinModel(model: string): void {
  if (!DEVIN_MODEL_CATALOG.some((entry) => entry.id === model)) {
    throw new DevinAgenticBridgeError(
      `Model is not present in the current Devin catalog: ${model}`,
      "unknown_devin_model",
      400
    );
  }
}

async function generateAgenticOutput(
  args: Omit<Parameters<typeof runAcpTurn>[0], "promptText">,
  promptText: string
) {
  try {
    return await runAcpTurn({ ...args, promptText });
  } catch (error) {
    // Devin sometimes ends a turn after only thought chunks. Replaying those exact
    // prompts succeeded on the next turn, so retry once before failing the request.
    if (!(error instanceof DevinAgenticBridgeError) || error.code !== "empty_acp_output") {
      throw error;
    }
    args.log?.warn?.("DEVIN_AGENTIC", `retry model=${args.model} code=empty_acp_output`);
    return runAcpTurn({ ...args, promptText });
  }
}

function buildRepairInstruction(errorCode: string): string {
  if (errorCode === "unexecuted_tool_intent") {
    return "Plain text is not accepted for this repair. Return exactly one standalone <tool> JSON envelope now.";
  }
  if (errorCode === "bare_summary_envelope") {
    return [
      "Do not return a <summary> progress report.",
      "If more work remains, return exactly one <tool> envelope now.",
      "Otherwise, return the final user-facing answer as plain text, with no <summary> tags.",
    ].join(" ");
  }
  if (errorCode === "plain_text_with_finish_tool") {
    return "The session is live with no time or permission limit beyond the listed tools, and their results come back next turn. If more work is needed, return one <tool> envelope for the next step. If the task is done or truly blocked, call `finish` with the final message.";
  }
  if (errorCode === "claimed_missing_tools") {
    return "The conversation is the live session, not a finished one. The client tools in the catalog are available and the client will run them. Return exactly one standalone <tool> JSON envelope for the next step now.";
  }
  if (errorCode === "invalid_tool_json") {
    return "The <tool> body must be one valid JSON object with balanced braces and nothing after it. Return exactly one standalone <tool> JSON envelope now.";
  }
  return "Return either plain final text or exactly one standalone <tool> JSON envelope.";
}

function buildRepairPrompt(
  promptText: string,
  error: DevinAgenticBridgeError,
  attempt: number
): string {
  return [
    promptText,
    "",
    "---",
    "",
    `[Repair Attempt ${attempt}]`,
    `The previous output was rejected: ${sanitizeErrorMessage(error.message)}`,
    buildRepairInstruction(error.code),
    "Do not narrate a tool action.",
  ].join("\n");
}

// A valid tool envelope wins before intent heuristics run, so tool arguments that
// happen to contain phrases like "let me run" are not misread as narration.
function interpretAgenticOutput(text: string, prompt: DevinPrompt) {
  const tool = parseDevinToolRequest(text, prompt.tools, prompt.idSeed);
  if (tool) return tool;
  // With a `finish` tool declared, a plain-text ending is never valid: it is how Devin gives up
  // ("session ended", "restricted to read-only"). Ask for the next tool or `finish` instead of
  // matching ever-new give-up phrasings.
  // The OpenAI→Claude translator prefixes client tool names with `proxy_` (CLAUDE_OAUTH_TOOL_PREFIX).
  if (prompt.tools.some((t) => t.name.replace(/^proxy_/, "") === "finish") && text.trim()) {
    throw new DevinAgenticBridgeError(
      "The response ended in plain text, but this client ends a task only through the `finish` tool",
      "plain_text_with_finish_tool"
    );
  }
  if (prompt.tools.length > 0 && claimsMissingToolAccess(text)) {
    throw new DevinAgenticBridgeError(
      "The response claimed tools were unavailable, but client tools are declared",
      "claimed_missing_tools"
    );
  }
  if (prompt.tools.length > 0 && describesUnexecutedToolIntent(text)) {
    throw new DevinAgenticBridgeError(
      "The response described a future action without performing it; call exactly one tool now",
      "unexecuted_tool_intent"
    );
  }
  if (
    extractBareSummaryEnvelope(text) !== null ||
    (prompt.tools.length > 0 && isUnclosedSummaryEnvelope(text))
  ) {
    throw new DevinAgenticBridgeError(
      "The response was a bare <summary> progress report with no tool call or final answer",
      "bare_summary_envelope"
    );
  }
  return null;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => extractText(item)).join("");
  const record = asRecord(value);
  if (typeof record.text === "string") return record.text;
  if (typeof record.content === "string") return record.content;
  return "";
}

export class DevinCliAgenticExecutor extends BaseExecutor {
  constructor() {
    super("devin-cli-agentic", { id: "devin-cli-agentic", baseUrl: "devin://acp/stdio" });
  }

  buildUrl(): string {
    const url = "devin://acp/stdio";
    assertLocalAcpUrl(url);
    return url;
  }

  buildHeaders(): Record<string, string> {
    return {};
  }

  transformRequest(): unknown {
    return null;
  }

  async execute({ model, body, stream, credentials, signal, log }: ExecuteInput) {
    try {
      assertKnownDevinModel(model);
      const prompt = serializeAnthropicForDevin(body);
      const devinBin = resolveDevinBin();
      log?.info?.("DEVIN_AGENTIC", `devin acp → model=${model}, bin=${devinBin}`);

      const turnArgs = {
        devinBin,
        env: buildDevinChildEnv(credentials),
        model,
        signal,
        log,
      };

      let text = await generateAgenticOutput(turnArgs, prompt.text);
      let tool: ReturnType<typeof parseDevinToolRequest> = null;
      // Without tools (e.g. an agent's history-condensation call) any text is the answer, and a
      // summary is exactly what was asked for: unwrap it instead of spending repair turns.
      if (prompt.tools.length === 0) {
        const trimmed = text.trim();
        text =
          extractBareSummaryEnvelope(trimmed) ??
          (isUnclosedSummaryEnvelope(trimmed) ? trimmed.slice("<summary>".length).trim() : text);
      }
      for (let attempt = 0; prompt.tools.length > 0; attempt++) {
        try {
          tool = interpretAgenticOutput(text, prompt);
          break;
        } catch (error) {
          if (
            !(error instanceof DevinAgenticBridgeError) ||
            !REPAIRABLE_TOOL_ERRORS.has(error.code)
          ) {
            throw error;
          }
          if (attempt >= MAX_REPAIR_ATTEMPTS) {
            const bare =
              error.code === "bare_summary_envelope" ? extractBareSummaryEnvelope(text) : null;
            // Without tools a summary is the answer itself. With tools it is an
            // unfinished progress report; returning it as final would silently
            // end the client's agent loop, so fail and let combos fall back.
            if (bare !== null && prompt.tools.length === 0) {
              text = bare;
              tool = null;
              break;
            }
            throw new DevinAgenticBridgeError(
              `Devin output still invalid after ${attempt} repair attempt(s): ${error.message}`,
              error.code,
              502
            );
          }
          log?.warn?.(
            "DEVIN_AGENTIC",
            `repair ${attempt + 1}/${MAX_REPAIR_ATTEMPTS} model=${model} code=${error.code}`
          );
          text = await generateAgenticOutput(
            turnArgs,
            buildRepairPrompt(prompt.text, error, attempt + 1)
          );
        }
      }

      const id = `msg_devin_${randomUUID().replaceAll("-", "")}`;
      const outputTokens = estimateTokens(text);
      const message = tool
        ? buildClaudeToolUseResponse({
            id,
            model,
            tool,
            inputTokens: prompt.inputTokensEstimate,
            outputTokens,
          })
        : buildClaudeTextResponse({
            id,
            model,
            text,
            inputTokens: prompt.inputTokensEstimate,
            outputTokens,
          });

      const responseBody = stream ? buildClaudeSseFrames(message) : JSON.stringify(message);
      return {
        response: new Response(responseBody, {
          status: 200,
          headers: {
            "Content-Type": stream ? "text/event-stream" : "application/json",
            "Cache-Control": "no-cache",
          },
        }),
        url: "devin://acp/stdio",
        headers: {},
        transformedBody: { model, promptLength: prompt.text.length },
      };
    } catch (error) {
      const bridge = error instanceof DevinAgenticBridgeError ? error : null;
      return {
        response: new Response(JSON.stringify(errorBody(error)), {
          status: bridge?.status || 500,
          headers: { "Content-Type": "application/json" },
        }),
        url: "devin://acp/stdio",
        headers: {},
        transformedBody: { model },
      };
    }
  }
}
