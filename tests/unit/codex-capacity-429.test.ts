import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-capacity-429-"));
process.env.DATA_DIR = dataDir;
const core = await import("../../src/lib/db/core.ts");
const providers = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const capacity429 = await import("../../open-sse/services/codexAccount/capacity429.ts");
const profile = {
  ...fallback.getProviderProfile("codex"),
  baseCooldownMs: 5000,
  maxCooldownMs: 5000,
  useUpstreamRetryHints: true,
};

async function seed(disableCooling = false) {
  return providers.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "synthetic",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { disableCooling, quotaPreflightEnabled: false },
  });
}

test.after(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("transient Codex capacity 429 with disableCooling does not persist virtual quota", async () => {
  const conn = await seed(true);
  const result = await auth.markAccountUnavailable(
    conn.id,
    429,
    "Codex is at capacity, please try again later",
    "codex",
    "gpt-5.3-codex",
    profile
  );
  const persisted = await providers.getProviderConnectionById(conn.id);
  assert.equal(result.shouldFallback, true);
  assert.equal(result.cooldownMs, 0);
  assert.ok(persisted);
  assert.equal(persisted.testStatus, "active");
  assert.ok(!persisted.rateLimitedUntil);
  assert.equal(
    (persisted.providerSpecificData as Record<string, unknown>).codexScopeRateLimitedUntil,
    undefined
  );
  assert.equal(fallback.isModelLocked("codex", conn.id, "gpt-5.3-codex"), false);
  assert.equal(fallback.isModelLocked("codex", conn.id, "gpt-5.4"), false);
});

test("transient Codex capacity 429 briefly locks only the attempted model", async () => {
  const conn = await seed();
  const result = await auth.markAccountUnavailable(
    conn.id,
    429,
    "Codex is at capacity, please try again later",
    "codex",
    "gpt-5.3-codex",
    profile
  );
  const persisted = await providers.getProviderConnectionById(conn.id);
  assert.ok(result.cooldownMs > 0 && result.cooldownMs <= 60_000);
  assert.ok(persisted);
  assert.ok(!persisted.rateLimitedUntil);
  assert.equal(
    (persisted.providerSpecificData as Record<string, unknown>).codexScopeRateLimitedUntil,
    undefined
  );
  assert.equal(fallback.isModelLocked("codex", conn.id, "gpt-5.3-codex"), true);
  assert.equal(fallback.isModelLocked("codex", conn.id, "gpt-5.4"), false);
});

test("exhausted Codex quota headers retain the scoped quota cooldown", async () => {
  const conn = await seed(true);
  const result = await auth.markAccountUnavailable(
    conn.id,
    429,
    "Codex is at capacity, please try again later",
    "codex",
    "gpt-5.3-codex",
    profile,
    {
      headers: {
        "x-codex-5h-usage": "100",
        "x-codex-5h-limit": "100",
        "x-codex-5h-reset-at": new Date(Date.now() + 60_000).toISOString(),
      },
    }
  );
  const persisted = await providers.getProviderConnectionById(conn.id);
  assert.equal(result.shouldFallback, true);
  assert.ok(persisted);
  assert.ok(
    (persisted.providerSpecificData as Record<string, unknown>).codexScopeRateLimitedUntil,
    "authoritative exhausted quota remains scoped even when the body mentions capacity"
  );
});

test("Codex capacity classifier requires capacity evidence and rejects exhausted quota signals", () => {
  const body = "Codex is at capacity, please try again later";
  assert.equal(capacity429.isTransientCodexCapacity429(429, body), true);
  assert.equal(capacity429.isTransientCodexCapacity429(503, body), false);
  assert.equal(capacity429.isTransientCodexCapacity429(429, "Rate limit exceeded"), false);
  assert.equal(
    capacity429.isTransientCodexCapacity429(429, body, {
      "x-codex-5h-usage": "100",
      "x-codex-5h-limit": "100",
    }),
    false
  );
  assert.equal(
    capacity429.isTransientCodexCapacity429(429, body, {
      "x-codex-5h-usage": "95",
      "x-codex-5h-limit": "100",
    }),
    true
  );
});
