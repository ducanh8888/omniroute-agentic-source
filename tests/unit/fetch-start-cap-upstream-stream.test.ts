import { test } from "node:test";
import assert from "node:assert/strict";
import { BaseExecutor } from "../../open-sse/executors/base.ts";

// #11526 follow-up: the headers-phase cap must follow what is requested from the
// UPSTREAM, not the client's stream flag. Executors such as codex always ask the
// upstream for SSE even when the client sent stream=false; a headers hang there is
// a genuine stall and must fail over at the cap instead of the flat 600s default.

class CapExecutor extends BaseExecutor {
  constructor(private readonly upstreamStream: boolean) {
    super("test-provider", {
      baseUrls: ["https://primary.example/v1/chat/completions"],
      timeoutMs: 5_000,
      fetchStartTimeoutCapMs: 50,
    });
  }

  async transformRequest(_model: string, body: Record<string, unknown>) {
    return { ...body, stream: this.upstreamStream };
  }
}

function hangingFetch() {
  return (_url: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
}

async function timeToFailure(upstreamStream: boolean): Promise<number> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = hangingFetch() as typeof fetch;
  const started = Date.now();
  try {
    await new CapExecutor(upstreamStream)
      .execute({
        model: "test-model",
        body: { messages: [{ role: "user", content: "hi" }] },
        stream: false,
        credentials: {},
      })
      .catch(() => undefined);
    return Date.now() - started;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("non-stream client + SSE upstream: headers hang is cut at the cap", async () => {
  const elapsed = await timeToFailure(true);
  assert.ok(elapsed < 2_000, `expected the 50ms cap to apply, took ${elapsed}ms`);
});

test("non-stream client + non-stream upstream: keeps the flat timeout", async () => {
  const elapsed = await timeToFailure(false);
  assert.ok(elapsed >= 4_000, `expected the flat 5s timeout, took ${elapsed}ms`);
});
