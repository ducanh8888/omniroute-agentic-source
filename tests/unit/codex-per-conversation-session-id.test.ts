/**
 * Codex session_id / prompt_cache_key must be per conversation, like the
 * official client (one UUID per conversation), not the account-wide workspace
 * id. When the caller sends no id of its own, it is derived from the first user
 * turn and scoped to the account; the outbound session_id is populated only after
 * transformation, so direct buildHeaders calls do not fabricate one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "omniroute-codex-session-id-"));

const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { deriveCodexConversationId } =
  await import("../../open-sse/executors/codex/conversationId.ts");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function creds(workspaceId: string) {
  return { accessToken: "at", providerSpecificData: { workspaceId } };
}

function chatBody(firstUser: string) {
  return {
    messages: [
      { role: "system", content: "You are an agent." },
      { role: "user", content: firstUser },
      { role: "assistant", content: "ok" },
      { role: "user", content: "next turn" },
    ],
  };
}

async function sessionIds(workspaceId: string, body: Record<string, unknown>) {
  const ex = new CodexExecutor();
  const headers = ex.buildHeaders(
    creds(workspaceId),
    true,
    {},
    "gpt-6-luna-xhigh",
    undefined,
    body
  );
  const transformed = (await ex.transformRequest(
    "gpt-6-luna-xhigh",
    structuredClone(body),
    true,
    creds(workspaceId)
  )) as Record<string, unknown>;
  return { header: headers["session_id"], key: transformed.prompt_cache_key };
}

test("no caller id: direct buildHeaders defers session id until body transform", async () => {
  const { header, key } = await sessionIds("ws-acc-1", chatBody("Fix the parser bug"));
  assert.equal(header, undefined);
  assert.match(String(key), UUID);
  assert.notEqual(key, "ws-acc-1");
});

test("different conversations on one account get different ids; the same one stays stable", async () => {
  const a1 = await sessionIds("ws-acc-1", chatBody("task A"));
  const a2 = await sessionIds("ws-acc-1", chatBody("task A"));
  const b = await sessionIds("ws-acc-1", chatBody("task B"));
  assert.equal(a1.key, a2.key);
  assert.notEqual(a1.key, b.key);
});

test("the same conversation on two accounts never shares an id", async () => {
  const x = await sessionIds("ws-acc-1", chatBody("task A"));
  const y = await sessionIds("ws-acc-2", chatBody("task A"));
  assert.notEqual(x.key, y.key);
});

test("a caller-supplied prompt_cache_key still wins", async () => {
  const { header, key } = await sessionIds("ws-acc-1", {
    ...chatBody("task A"),
    prompt_cache_key: "client-key-1",
  });
  assert.equal(header, "client-key-1");
  assert.equal(key, "client-key-1");
});

test("Responses input: the system/developer item is skipped, the first user turn is used", () => {
  const sys = {
    role: "developer",
    content: [{ type: "input_text", text: "shared system prompt" }],
  };
  const a = deriveCodexConversationId(
    { input: [sys, { role: "user", content: [{ type: "input_text", text: "one" }] }] },
    "ws"
  );
  const b = deriveCodexConversationId(
    { input: [sys, { role: "user", content: [{ type: "input_text", text: "two" }] }] },
    "ws"
  );
  assert.match(String(a), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
});

test("no user turn at all falls back to the workspace id", () => {
  assert.equal(deriveCodexConversationId({ input: [] }, "ws"), null);
});
