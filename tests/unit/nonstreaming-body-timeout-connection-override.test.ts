import test from "node:test";
import assert from "node:assert/strict";

import { FETCH_BODY_TIMEOUT_MS } from "../../open-sse/config/constants.ts";
import {
  readNonStreamingResponseBody,
  resolveNonStreamingBodyTimeoutMs,
} from "../../open-sse/handlers/chatCore/nonStreamingResponseBody.ts";

test("connection timeout only raises the non-streaming body budget", () => {
  assert.equal(resolveNonStreamingBodyTimeoutMs(undefined), FETCH_BODY_TIMEOUT_MS);
  assert.equal(resolveNonStreamingBodyTimeoutMs(Number.NaN), FETCH_BODY_TIMEOUT_MS);
  assert.equal(resolveNonStreamingBodyTimeoutMs(600_000), Math.max(FETCH_BODY_TIMEOUT_MS, 600_000));
  assert.equal(resolveNonStreamingBodyTimeoutMs(1), FETCH_BODY_TIMEOUT_MS);
});

test("an explicit body budget governs the SSE drain deadline", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {\"a\":1}\n\n"));
      // never closes: the read must time out at the explicit budget
    },
  });
  const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
  const started = Date.now();
  await assert.rejects(
    readNonStreamingResponseBody(response, "text/event-stream", true, undefined, 150),
    /Response body read timeout after 1[0-5][0-9]ms/
  );
  assert.ok(Date.now() - started < 5_000);
});
