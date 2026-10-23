import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTempDataDir } from "../_setup/tempDataDir.ts";

const fixture = join(process.cwd(), "tests/fixtures/fake-zcode-app-server.mjs");
const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "omniroute-zcode-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const CREDENTIAL_SECRET = "unit-test-secret";
const TEST_JWT = "unit-test-jwt";
const ZCODE_HOME = mkdtempSync(join(tmpdir(), "omniroute-zcode-home-"));
process.env.ZCODE_DATA_BASE_DIR = join(ZCODE_HOME, ".zcode");
process.env.ZCODE_CREDENTIAL_SECRET = CREDENTIAL_SECRET;
process.env.ZCODE_BUILTIN_REVISION = "zcode-builtin:31:fixture";

function encryptZcodeValue(value: string, secret: string): string {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["enc:v1:", iv.toString("base64url"), ".", cipher.getAuthTag().toString("base64url"), ".", data.toString("base64url")].join("");
}

mkdirSync(join(process.env.ZCODE_DATA_BASE_DIR, "v2"), { recursive: true });
writeFileSync(
  join(process.env.ZCODE_DATA_BASE_DIR, "v2", "credentials.json"),
  JSON.stringify({ zcodejwttoken: encryptZcodeValue(TEST_JWT, CREDENTIAL_SECRET) })
);

test.after(() => {
  cleanupTempDataDir(TEST_DATA_DIR);
  rmSync(ZCODE_HOME, { recursive: true, force: true });
});

async function loadZcodeExecutor() {
  return import("../../open-sse/executors/zcode.ts");
}

function requestBody() {
  return {
    messages: [
      { role: "system", content: "You are a coding assistant." },
      { role: "user", content: "Reply with a short status." },
    ],
  };
}

function makeExecutor(ZcodeExecutor: new (options: Record<string, unknown>) => {
  execute: (input: Record<string, unknown>) => Promise<{ response?: Response } | Response>;
}) {
  return new ZcodeExecutor({
    command: process.execPath,
    args: [fixture],
    cwd: process.cwd(),
    requestTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    pollIntervalMs: 1,
  });
}

test("ZCode accepts GLM Coding Plan models and rejects unsafe/unknown ids", async () => {
  const { resolveZcodeModel } = await loadZcodeExecutor();
  assert.deepEqual(resolveZcodeModel("glm-5.2"), { ok: true, model: "glm-5.2", protocolModel: "GLM-5.2" });
  assert.deepEqual(resolveZcodeModel("glm-5.3-flash"), {
    ok: true,
    model: "glm-5.3-flash",
    protocolModel: "GLM-5.3-Flash",
  });
  assert.equal(resolveZcodeModel("glm-5.2-high").ok, false);
  assert.equal(resolveZcodeModel("glm-5.3-low").ok, false);
  assert.equal(resolveZcodeModel("-unexpected").ok, false);
  assert.equal(resolveZcodeModel("unknown-model").ok, false);
});

test("ZCode decrypts the local credential store and reads the built-in revision from app-server logs", async () => {
  const { decryptZcodeCredentialValue, readZcodeSessionJwt, readZcodeBuiltinRevisionFromLogs } = await loadZcodeExecutor();
  const encrypted = encryptZcodeValue("hello", "secret");
  assert.equal(decryptZcodeCredentialValue(encrypted, "secret"), "hello");
  assert.equal(readZcodeSessionJwt(), TEST_JWT);

  const logBase = join(ZCODE_HOME, "logbase");
  const logDir = join(logBase, "cli", "log");
  mkdirSync(logDir, { recursive: true });
  const attemptId = "attempt-fixture-1";
  const startedAt = Date.now();
  const lines = [
    JSON.stringify({ timestamp: new Date(startedAt).toISOString(), event: "zcode_protocol.startup.storage_state", context: { attemptId } }),
    JSON.stringify({
      timestamp: new Date(startedAt + 50).toISOString(),
      event: "zcode_protocol.provider_registry.ready",
      context: { accountRevision: `account:[\"zcode-builtin:31:deadbeef\",[],null]`, providerCount: 0 },
    }),
  ];
  writeFileSync(join(logDir, "zcode-2026-10-15.jsonl"), `${lines.join("\n")}\n`);
  assert.equal(
    readZcodeBuiltinRevisionFromLogs({ dataBase: logBase, attemptId, startedAtMs: startedAt }),
    "zcode-builtin:31:deadbeef"
  );
  // Revision giả (không có attemptId khớp) vẫn đọc được dòng ready mới nhất.
  assert.equal(
    readZcodeBuiltinRevisionFromLogs({ dataBase: logBase, attemptId: "missing", startedAtMs: startedAt }),
    "zcode-builtin:31:deadbeef"
  );
});

test("ZCode runs a local app-server turn and returns an OpenAI chat completion", async () => {
  const { ZcodeExecutor } = await loadZcodeExecutor();
  const executor = makeExecutor(ZcodeExecutor);

  const result = await executor.execute({
    model: "glm-5.2",
    body: requestBody(),
    stream: false,
    credentials: {},
  });
  const response = "response" in result ? result.response : result;
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /application\/json/);
  const body = await response.json();
  assert.equal(body.object, "chat.completion");
  assert.equal(body.model, "glm-5.2");
  assert.equal(body.choices?.[0]?.message?.role, "assistant");
  assert.match(body.choices?.[0]?.message?.content || "", /fake zcode response headers=true/);
  assert.match(body.choices?.[0]?.message?.content || "", new RegExp(`jwt=${TEST_JWT}`));
  assert.equal(body.choices?.[0]?.finish_reason, "stop");
});

test("ZCode buffers the completed turn into OpenAI SSE when stream=true", async () => {
  const { ZcodeExecutor } = await loadZcodeExecutor();
  const executor = makeExecutor(ZcodeExecutor);

  const result = await executor.execute({
    model: "glm-5.2",
    body: requestBody(),
    stream: true,
    credentials: {},
  });
  const response = "response" in result ? result.response : result;
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
  assert.match(text, /fake zcode response/);
  assert.match(text, /data: \[DONE\]/);
});
