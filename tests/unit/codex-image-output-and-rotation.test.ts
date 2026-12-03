/**
 * Codex image generation: client-selectable output format/compression,
 * account rotation on per-account failures, n>1 fan-out across accounts, and
 * connection attribution for image call logs.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { handleImageGeneration, resolveCodexImageOutputFormat, resolveCodexImageOutputCompression } =
  await import("../../open-sse/handlers/imageGeneration.ts");
const { executeImageWithCredentialFallback, executeImageFanOutAcrossAccounts } =
  await import("../../src/sse/services/imageCredentialRetry.ts");
const { getCallLogApiKeyContext, runWithCallLogApiKeyContext } =
  await import("../../src/lib/usage/callLogApiKeyContext.ts");

function codexSSE(result: string) {
  const frame = JSON.stringify({
    type: "response.output_item.done",
    item: { type: "image_generation_call", id: "ig_1", status: "completed", result },
  });
  return `event: response.output_item.done\ndata: ${frame}\n`;
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
    return out;
  } catch (error) {
    restore();
    throw error;
  }
}

test("resolveCodexImageOutputFormat: client value wins, then env, then png", () =>
  withEnv({ OMNIROUTE_CODEX_IMAGE_FORMAT: undefined }, () => {
    assert.equal(resolveCodexImageOutputFormat(undefined), "png");
    assert.equal(resolveCodexImageOutputFormat("JPG"), "jpeg");
    assert.equal(resolveCodexImageOutputFormat("webp"), "webp");
    assert.equal(resolveCodexImageOutputFormat("gif"), "png");
    process.env.OMNIROUTE_CODEX_IMAGE_FORMAT = "jpeg";
    assert.equal(resolveCodexImageOutputFormat(undefined), "jpeg");
    assert.equal(resolveCodexImageOutputFormat("png"), "png");
  }));

test("resolveCodexImageOutputCompression: only for jpeg/webp, validated 0-100", () =>
  withEnv({ OMNIROUTE_CODEX_IMAGE_COMPRESSION: undefined }, () => {
    assert.equal(resolveCodexImageOutputCompression(80, "png"), null);
    assert.equal(resolveCodexImageOutputCompression(80, "jpeg"), 80);
    assert.equal(resolveCodexImageOutputCompression("70", "webp"), 70);
    assert.equal(resolveCodexImageOutputCompression(101, "jpeg"), null);
    assert.equal(resolveCodexImageOutputCompression(undefined, "jpeg"), null);
    process.env.OMNIROUTE_CODEX_IMAGE_COMPRESSION = "85";
    assert.equal(resolveCodexImageOutputCompression(undefined, "jpeg"), 85);
    assert.equal(resolveCodexImageOutputCompression(60, "jpeg"), 60);
  }));

test("codex image: forwards output_format/compression/background and labels data URLs", async () => {
  const originalFetch = globalThis.fetch;
  let captured: any;
  globalThis.fetch = (async (_url: unknown, options: any = {}) => {
    captured = JSON.parse(String(options.body || "{}"));
    return new Response(codexSSE("YWJj"), { status: 200 });
  }) as typeof fetch;
  try {
    const result: any = await handleImageGeneration({
      body: {
        model: "codex/gpt-5.6-sol",
        prompt: "kitten",
        output_format: "jpeg",
        output_compression: 85,
        background: "opaque",
        response_format: "url",
      },
      credentials: { accessToken: "codex-token" },
      log: null,
    });
    assert.equal(result.success, true);
    assert.deepEqual(captured.tools, [
      {
        type: "image_generation",
        output_format: "jpeg",
        output_compression: 85,
        background: "opaque",
      },
    ]);
    assert.equal(result.data.data[0].url, "data:image/jpeg;base64,YWJj");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("codex image: env default format applies when the client sends none", async () => {
  const originalFetch = globalThis.fetch;
  let captured: any;
  globalThis.fetch = (async (_url: unknown, options: any = {}) => {
    captured = JSON.parse(String(options.body || "{}"));
    return new Response(codexSSE("YWJj"), { status: 200 });
  }) as typeof fetch;
  try {
    await withEnv(
      { OMNIROUTE_CODEX_IMAGE_FORMAT: "jpeg", OMNIROUTE_CODEX_IMAGE_COMPRESSION: "85" },
      async () => {
        await handleImageGeneration({
          body: { model: "codex/gpt-5.6-sol", prompt: "kitten" },
          credentials: { accessToken: "codex-token" },
          log: null,
        });
        assert.equal(captured.tools[0].output_format, "jpeg");
        assert.equal(captured.tools[0].output_compression, 85);
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const status of [429, 500, 503]) {
  test(`codex image: upstream ${status} is marked retryable for account rotation`, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "limit" } }), { status })) as typeof fetch;
    try {
      const result: any = await handleImageGeneration({
        body: { model: "codex/gpt-5.6-sol", prompt: "kitten" },
        credentials: { accessToken: "codex-token" },
        log: null,
      });
      assert.equal(result.success, false);
      assert.equal(result.status, status);
      assert.equal(result.retryable, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("codex image: a 400 content error is not retryable", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "bad prompt" } }), {
      status: 400,
    })) as typeof fetch;
  try {
    const result: any = await handleImageGeneration({
      body: { model: "codex/gpt-5.6-sol", prompt: "kitten" },
      credentials: { accessToken: "codex-token" },
      log: null,
    });
    assert.equal(result.success, false);
    assert.notEqual(result.retryable, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("credential fallback binds the attempt's connection id for call logs", async () => {
  const seen: Array<string | null | undefined> = [];
  const accounts = [
    { connectionId: "conn-a", accessToken: "a" },
    { connectionId: "conn-b", accessToken: "b" },
  ];
  await runWithCallLogApiKeyContext({ apiKeyId: "key-1", apiKeyName: "k" }, () =>
    executeImageWithCredentialFallback({
      provider: "codex",
      requestedModel: "gpt-5.6-sol",
      credentials: accounts[0],
      selectNextCredentials: async (_p, _m, excluded) =>
        accounts.find((a) => !excluded.has(a.connectionId)) ?? null,
      execute: async (creds: any) => {
        // Inner wrappers (route API-key context) must not drop the connection.
        return runWithCallLogApiKeyContext({ apiKeyId: "key-1", apiKeyName: "k" }, async () => {
          const ctx = getCallLogApiKeyContext();
          seen.push(ctx?.connectionId);
          assert.equal(ctx?.apiKeyId, "key-1");
          return creds.connectionId === "conn-a"
            ? { success: false, status: 429, retryable: true }
            : { success: true, status: 200, data: { data: [{ b64_json: "x" }] } };
        });
      },
    })
  );
  assert.deepEqual(seen, ["conn-a", "conn-b"]);
});

test("fan-out starts each image on a different account and merges results", async () => {
  const accounts = ["conn-1", "conn-2", "conn-3"].map((id) => ({ connectionId: id }));
  const executed: string[] = [];
  const execution: any = await executeImageFanOutAcrossAccounts({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: accounts[0],
    count: 3,
    selectNextCredentials: async (_p, _m, excluded) =>
      accounts.find((a) => !excluded.has(a.connectionId)) ?? null,
    execute: async (creds: any) => {
      executed.push(creds.connectionId);
      return {
        success: true,
        status: 200,
        data: { created: 1, data: [{ b64_json: creds.connectionId }] },
      };
    },
  });
  assert.deepEqual([...executed].sort(), ["conn-1", "conn-2", "conn-3"]);
  assert.equal(execution.result.success, true);
  assert.deepEqual(execution.result.data.data.map((d: any) => d.b64_json).sort(), [
    "conn-1",
    "conn-2",
    "conn-3",
  ]);
});

test("fan-out reuses accounts when fewer are available and keeps partial successes", async () => {
  const only = { connectionId: "conn-only" };
  let calls = 0;
  const execution: any = await executeImageFanOutAcrossAccounts({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: only,
    count: 2,
    selectNextCredentials: async () => null,
    execute: async () => {
      calls += 1;
      return calls === 1
        ? { success: true, status: 200, data: { created: 1, data: [{ b64_json: "ok" }] } }
        : { success: false, status: 400, error: "bad" };
    },
  });
  assert.equal(calls, 2);
  assert.equal(execution.result.success, true);
  assert.equal(execution.result.data.data.length, 1);
});

test("fan-out returns the failure when every image fails", async () => {
  const execution: any = await executeImageFanOutAcrossAccounts({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: { connectionId: "conn-x" },
    count: 2,
    selectNextCredentials: async () => null,
    execute: async () => ({ success: false, status: 400, error: "bad" }),
  });
  assert.equal(execution.result.success, false);
  assert.equal(execution.result.status, 400);
});

test("codex image: requested size is named in the instructions, omitted otherwise", async () => {
  const originalFetch = globalThis.fetch;
  let captured: any;
  globalThis.fetch = (async (_url: unknown, options: any = {}) => {
    captured = JSON.parse(String(options.body || "{}"));
    return new Response(codexSSE("YWJj"), { status: 200 });
  }) as typeof fetch;
  try {
    await handleImageGeneration({
      body: { model: "codex/gpt-5.6-sol", prompt: "kitten", size: "1024x1536" },
      credentials: { accessToken: "codex-token" },
      log: null,
    });
    assert.match(captured.instructions, /with size set to 1024x1536\./);
    assert.equal(captured.tools[0].size, "1024x1536");

    await handleImageGeneration({
      body: { model: "codex/gpt-5.6-sol", prompt: "kitten" },
      credentials: { accessToken: "codex-token" },
      log: null,
    });
    assert.equal(
      captured.instructions,
      "You must call the image_generation tool exactly once to fulfill the user's request. Do not add narration."
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
