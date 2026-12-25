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
const { runImageComboTargets } = await import("../../open-sse/services/imageCombo.ts");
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

test("Codex fan-out preserves successful slots and reports failed slots", async () => {
  const accounts = [0, 1, 2].map((index) => ({ connectionId: `slot-${index}` }));
  const execution: any = await executeImageFanOutAcrossAccounts({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: accounts[0],
    count: 3,
    selectNextCredentials: async (_provider, _model, excluded) =>
      accounts.find((account) => !excluded.has(account.connectionId)) ?? null,
    execute: async (credentials: any) => {
      const index = Number(credentials.connectionId.slice(-1));
      return index === 1
        ? { success: false, status: 502, submissionState: "ambiguous" }
        : { success: true, data: { data: [{ b64_json: `image-${index}` }] } };
    },
  });
  assert.equal(execution.result.success, true);
  assert.deepEqual(execution.result.data.data, [{ b64_json: "image-0" }, { b64_json: "image-2" }]);
  assert.deepEqual(execution.result.data.partial_completion, {
    requested_count: 3,
    successful_slots: [0, 2],
    failures: [{ index: 1, status: 502, submission_ambiguous: true }],
  });
});

test("ambiguous Codex image failure does not rotate credentials", async () => {
  let calls = 0;
  const execution = await executeImageWithCredentialFallback({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: { connectionId: "first" },
    selectNextCredentials: async () => ({ connectionId: "second" }),
    execute: async () => {
      calls++;
      return { success: false, status: 502, retryable: true, submissionState: "ambiguous" };
    },
  });
  assert.equal(calls, 1);
  assert.equal(execution.result.success, false);
});

test("Codex hosted image treats transport and upstream 5xx failures as ambiguous", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const failure of ["network", "upstream", "empty"] as const) {
      globalThis.fetch = (async () => {
        if (failure === "network") throw new Error("connection lost");
        if (failure === "upstream") return new Response("failed", { status: 503 });
        return new Response("data: [DONE]\n\n", { status: 200 });
      }) as typeof fetch;
      const result: any = await handleImageGeneration({
        body: { model: "codex/gpt-5.6-sol", prompt: "kitten" },
        credentials: { accessToken: "codex-token" },
        log: null,
      });
      assert.equal(result.success, false);
      assert.equal(result.submissionState, "ambiguous", failure);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("all failed fan-out favors ambiguous failure over account rejection", async () => {
  const accounts = [0, 1].map((index) => ({ connectionId: `slot-${index}` }));
  const execution = await executeImageFanOutAcrossAccounts({
    provider: "codex",
    requestedModel: "gpt-5.6-sol",
    credentials: accounts[0],
    count: 2,
    selectNextCredentials: async (_provider, _model, excluded) =>
      accounts.find((account) => !excluded.has(account.connectionId)) ?? null,
    execute: async (credentials: any) =>
      credentials.connectionId === "slot-0"
        ? { success: false, status: 401 }
        : { success: false, status: 502, submissionState: "ambiguous" },
  });
  assert.equal(execution.result.status, 502);
  assert.equal(execution.result.submissionState, "ambiguous");
});

test("image combo stops before replaying ambiguous Codex submissions", async () => {
  let calls = 0;
  const run = await runImageComboTargets(
    [{ modelStr: "codex/gpt-5.6-sol" }, { modelStr: "codex/gpt-5.6-terra" }],
    {
      resolveProvider: (target: { modelStr: string }) => ({
        provider: "codex",
        model: target.modelStr,
      }),
      resolveCredentials: async () => ({ connectionId: "first" }),
      dispatch: async () => {
        calls++;
        return { success: false, status: 502, submissionState: "ambiguous" as const };
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(run.outcome, "terminal");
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
