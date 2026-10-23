import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ZcodeAppServerClient } from "../../open-sse/executors/zcodeProtocol.ts";

const fixture = join(process.cwd(), "tests/fixtures/fake-zcode-app-server.mjs");

test("ZCode protocol exchanges fragmented JSON-RPC lines and answers server requests", async () => {
  const serverRequests: string[] = [];
  const client = new ZcodeAppServerClient({
    command: process.execPath,
    args: [fixture],
    cwd: process.cwd(),
    startupTimeoutMs: 3000,
    requestTimeoutMs: 3000,
    onServerRequest: (method, params) => {
      serverRequests.push(method);
      if (method === "interaction/requestProviderRuntimeHeaders") {
        return { headersApplied: true, requestAuth: { apiKey: "fixture-jwt" } };
      }
      return {};
    },
  });
  try {
    await client.start();
    const created = await client.call("session/create", {
      workspace: { workspaceKey: "/workspace", workspacePath: "/workspace" },
      model: { providerId: "account:zai-start-plan", modelId: "GLM-5.2" },
    });
    const session = (created as { session?: { sessionId?: string } })?.session;
    assert.equal(session?.sessionId, "fake-zcode-session");
    assert.deepEqual(serverRequests, ["session/requestRuntimePreferences"]);

    const first = await client.call("session/read", { sessionId: session?.sessionId });
    assert.equal((first as { session?: { status?: string } })?.session?.status, "running");

    const second = (await client.call("session/read", { sessionId: session?.sessionId })) as {
      messages?: { info?: { role?: string }; parts?: { text?: string }[] }[];
    };
    const assistant = second.messages?.find((message) => message.info?.role === "assistant");
    assert.match(assistant?.parts?.[0]?.text || "", /fake zcode response headers=true jwt=fixture-jwt/);
    assert.deepEqual(serverRequests, [
      "session/requestRuntimePreferences",
      "interaction/requestProviderRuntimeHeaders",
    ]);
  } finally {
    await client.close();
  }
});
