import test from "node:test";
import assert from "node:assert/strict";

import {
  waitOutEmptyComboPool,
  isTransientlyEmptyPool,
  emptyPoolWaitMs,
  EMPTY_POOL_DEFAULT_WAIT_MS,
} from "../../open-sse/services/combo/emptyPoolWait.ts";
import {
  buildAllTargetsCoolingDownResponse,
  COMBO_POOL_EMPTY_HEADER,
} from "../../open-sse/services/combo/pinRecovery.ts";

const settings = { enabled: true, maxWaitMs: 90_000, maxAttempts: 5, budgetMs: 300_000 };
const log = { info: () => {} };
const rateLimitedPool = [
  {
    provider: "codex",
    model: "gpt-6.1-terra",
    reason: "rate_limited" as const,
    retryAfterMs: null,
  },
  {
    provider: "antigravity",
    model: "gemini-3.8-flash-tiered",
    reason: "unavailable" as const,
    retryAfterMs: null,
  },
];
const emptyPool = () => ({ earlyResponse: buildAllTargetsCoolingDownResponse(rateLimitedPool)! });
const dispatchable = { orderedTargets: [{ modelStr: "codex/gpt-6.1-terra" }] } as never;

test("a rate-limited target makes the emptied pool a retryable 503 (no timer → no Retry-After)", async () => {
  const res = buildAllTargetsCoolingDownResponse(rateLimitedPool)!;
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), null);
  assert.equal(res.headers.get(COMBO_POOL_EMPTY_HEADER), "1");
  const body = await res.json();
  assert.equal(body.error.code, "all_targets_cooling_down");
});

test("only permanent exclusions keep the 404 path (no cooling response)", () => {
  assert.equal(
    buildAllTargetsCoolingDownResponse([
      { provider: "codex", model: "m", reason: "unavailable", retryAfterMs: null },
    ]),
    null
  );
});

test("timed cooling-down responses are also marked as an empty pool", () => {
  const res = buildAllTargetsCoolingDownResponse([
    { provider: "codex", model: "m", reason: "model_lockout", retryAfterMs: 4000 },
  ])!;
  assert.equal(res.headers.get(COMBO_POOL_EMPTY_HEADER), "1");
  assert.equal(isTransientlyEmptyPool({ earlyResponse: res }), true);
});

test("other early responses are not treated as a transient empty pool", () => {
  const other = { earlyResponse: new Response("x", { status: 404 }) };
  assert.equal(isTransientlyEmptyPool(other), false);
  assert.equal(isTransientlyEmptyPool(dispatchable), false);
});

test("wait respects Retry-After, the floor, maxWaitMs and remaining budget", () => {
  assert.equal(emptyPoolWaitMs(emptyPool(), settings, 300_000), 15_000);
  assert.equal(emptyPoolWaitMs(emptyPool(), { maxWaitMs: 5_000 }, 300_000), 5_000);
  assert.equal(emptyPoolWaitMs(emptyPool(), settings, 3_000), 3_000);
  assert.equal(
    emptyPoolWaitMs({ earlyResponse: new Response("", { status: 503 }) }, settings, 300_000),
    EMPTY_POOL_DEFAULT_WAIT_MS
  );
});

test("re-resolves after waiting and returns the recovered pool", async () => {
  const waits: number[] = [];
  let calls = 0;
  const result = await waitOutEmptyComboPool(
    emptyPool(),
    async () => (++calls < 2 ? emptyPool() : dispatchable),
    settings,
    null,
    log,
    "agentrt-audit",
    async (ms) => {
      waits.push(ms);
      return true;
    }
  );
  assert.equal(result, dispatchable);
  assert.deepEqual(waits, [15_000, 15_000]);
});

test("stops at maxAttempts / budget and returns the last 503", async () => {
  const waits: number[] = [];
  const result = await waitOutEmptyComboPool(
    emptyPool(),
    async () => emptyPool(),
    { ...settings, maxAttempts: 3, budgetMs: 40_000 },
    null,
    log,
    "c",
    async (ms) => {
      waits.push(ms);
      return true;
    }
  );
  assert.ok("earlyResponse" in result && result.earlyResponse.status === 503);
  assert.deepEqual(waits, [15_000, 15_000, 10_000]);
});

test("disabled setting or client abort skips the wait", async () => {
  let waited = false;
  const first = emptyPool();
  const off = await waitOutEmptyComboPool(
    first,
    async () => dispatchable,
    { ...settings, enabled: false },
    null,
    log,
    "c",
    async () => {
      waited = true;
      return true;
    }
  );
  assert.equal(off, first);
  assert.equal(waited, false);

  const aborted = await waitOutEmptyComboPool(
    first,
    async () => dispatchable,
    settings,
    null,
    log,
    "c",
    async () => false
  );
  assert.equal(aborted, first);
});
