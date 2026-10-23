// Fake ZCode app-server (ZCode Protocol v1): newline-delimited JSON-RPC.
// Client requests: {id, method, params}; responses: {id, result} | {id, error}.
// The server also emits notifications and asks its host for runtime state.
let buffer = "";
const sessionId = "fake-zcode-session";
let serverSeq = 0;
let readCount = 0;
let selectedModel = null;
const pendingServerRequests = new Map();

function write(message) {
  const line = `${JSON.stringify(message)}\n`;
  // Deliver each message in two chunks to exercise fragmented reads.
  const split = Math.max(1, Math.floor(line.length / 2));
  process.stdout.write(line.slice(0, split));
  setTimeout(() => process.stdout.write(line.slice(split)), 1);
}

function askServer(method, params) {
  const id = `server-${++serverSeq}`;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    write({ id, method, params });
  });
}

async function handleMessage(message) {
  const id = message.id;
  if (serverResponsePending(id, message)) return;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  switch (message.method) {
    case "runtime/capabilities":
      write({ id, result: { independentPlanState: true } });
      return;
    case "provider/updateAccountConfig":
      write({
        id,
        result: {
          receivedRevision: params.revision,
          providerCount: Object.keys(params.providers || {}).length,
          status: "received",
        },
      });
      return;
    case "session/create": {
      const preferences = await askServer("session/requestRuntimePreferences", {
        sessionId,
        scope: "runtime-materialization",
      });
      selectedModel = params.model;
      write({
        id,
        result: {
          session: { sessionId, status: "idle", model: params.model, workspace: params.workspace },
          messages: [],
          runtimePreferences: preferences,
        },
      });
      return;
    }
    case "session/send":
      write({ id, result: { accepted: true, sessionId, stateRevision: 2 } });
      return;
    case "session/read": {
      readCount += 1;
      if (readCount === 1) {
        write({ id, result: { session: { sessionId, status: "running" }, messages: [] } });
        return;
      }
      const headers = await askServer("interaction/requestProviderRuntimeHeaders", {
        providerId: selectedModel?.providerId,
        modelSelection: selectedModel,
      });
      const jwt = headers?.requestAuth?.apiKey || "";
      write({
        id,
        result: {
          session: { sessionId, status: "completed", model: selectedModel },
          messages: [
            { info: { role: "user" }, parts: [{ type: "text", text: "prompt" }] },
            {
              info: { role: "assistant" },
              parts: [
                {
                  type: "text",
                  text: `fake zcode response headers=${headers?.headersApplied === true} jwt=${jwt}`,
                },
              ],
            },
          ],
        },
      });
      return;
    }
    case "session/close":
      write({ id, result: { closed: true } });
      return;
    default:
      write({ id, result: { ok: true } });
  }
}

function serverResponsePending(id, message) {
  if (id === undefined || id === null) return false;
  const key = String(id);
  const resolve = pendingServerRequests.get(key);
  if (!resolve) return false;
  pendingServerRequests.delete(key);
  resolve(message.result ?? message.error);
  return true;
}

process.stdout.write(
  `${JSON.stringify({ method: "startup/storageState", params: { schemaVersion: 1, attemptId: "fixture", sequence: 1, databaseId: "fixture", databaseKind: "session", phase: "ready", elapsedMs: 1 } })}\n`
);

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) {
      try {
        void handleMessage(JSON.parse(line));
      } catch {
        // Ignore malformed fixture input.
      }
    }
    newline = buffer.indexOf("\n");
  }
});

process.stdin.on("end", () => process.exit(0));
