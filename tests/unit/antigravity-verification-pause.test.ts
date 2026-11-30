// Antigravity answers `403 VALIDATION_REQUIRED` ("Verify your account to continue") until the
// operator completes Google's verification. Port of upstream ab680ebf: the connection is paused
// (never banned) so routing moves on to a sibling instead of retrying it, a deactivated / ToS
// violation account keeps its terminal classification, and a conclusive passing connection
// test lifts the pause.
import test from "node:test";
import assert from "node:assert/strict";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("antigravity-verification-pause");
const providersDb = await import("../../src/lib/db/providers.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { classifyProviderError, isAntigravityAccountVerificationRequired, PROVIDER_ERROR_TYPES } =
  await import("../../open-sse/services/errorClassifier.ts");
const { buildAntigravityUpstreamError } =
  await import("../../open-sse/executors/antigravityUpstreamError.ts");
const { getProviderCredentials, markAccountUnavailable } =
  await import("../../src/sse/services/auth.ts");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");
const { seedAntigravityIdeVersionCache, seedAntigravityCliVersionCache } =
  await import("../../open-sse/services/antigravityVersion.ts");
const { BaseExecutor, buildRequest, handleChat, resetStorage } = harness;

const MODEL = "gemini-3.8-flash-high";
const DAY_MS = 24 * 60 * 60 * 1000;
const LINK = "https://accounts.google.com/v3/signin/continue?plt=TOKEN0123&flowName=GlifWebSignIn";
const VALIDATION_BODY = JSON.stringify({
  error: {
    code: 403,
    message: "Verify your account to continue.",
    status: "PERMISSION_DENIED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "VALIDATION_REQUIRED",
        domain: "cloudcode-pa.googleapis.com",
        metadata: { validation_url: LINK },
      },
    ],
  },
});
// Same challenge with a neutral message: only the structured reason identifies it.
const REASON_ONLY_BODY = JSON.stringify({
  error: {
    code: 403,
    message: "Permission denied",
    status: "PERMISSION_DENIED",
    details: [{ reason: "VALIDATION_REQUIRED" }],
  },
});
const TOS_BODY = JSON.stringify({
  error: {
    code: 403,
    message:
      "This service has been disabled in this account for violation of Terms of Service. " +
      "Verify your account to continue.",
    status: "PERMISSION_DENIED",
    details: [{ reason: "TOS_VIOLATION" }],
  },
});

test.beforeEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = 0;
  await resetStorage();
  clearAllModelLockouts();
  seedAntigravityIdeVersionCache("2026.11.29-test");
  seedAntigravityCliVersionCache("2026.11.29-test");
});

test.afterEach(async () => {
  BaseExecutor.RETRY_CONFIG.delayMs = harness.originalRetryDelayMs;
  await resetStorage();
});

test.after(async () => {
  await harness.cleanup();
});

async function makeConn(provider = "agy", priority = 1) {
  const conn = (await providersDb.createProviderConnection({
    provider,
    authType: "oauth",
    name: `${provider}-verify-${priority}`,
    email: `ag-${Math.random().toString(36).slice(2)}@example.test`,
    accessToken: "ya29.test-token",
    refreshToken: "1//test-refresh",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    isActive: true,
    testStatus: "active",
    priority,
    providerSpecificData: { projectId: "project-verify" },
  })) as { id: string };
  return conn.id;
}

type Row = {
  isActive?: boolean;
  testStatus?: string;
  lastErrorType?: string | null;
  rateLimitedUntil?: string | null;
};

async function row(id: string): Promise<Row> {
  return ((await providersDb.getProviderConnectionById(id)) ?? {}) as Row;
}

// rateLimitedUntil comes back as an ISO string or as epoch-ms text ("1796119467426.0").
function pausedFor(r: Row): number {
  if (!r.rateLimitedUntil) return 0;
  const raw = String(r.rateLimitedUntil);
  const until = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : new Date(raw).getTime();
  return until - Date.now();
}

async function selectedConnection(provider: string, ...allowedConnections: string[]) {
  const credentials = await getProviderCredentials(provider, null, allowedConnections);
  return credentials && "connectionId" in credentials ? credentials.connectionId : undefined;
}

function stubCloudCode(status: number, body: string) {
  const counter = { generations: 0 };
  globalThis.fetch = async (url) => {
    const requestUrl = String(url);
    if (requestUrl.includes("cloudcode-pa")) {
      if (/:(stream)?generateContent/i.test(requestUrl)) counter.generations += 1;
      return new Response(body, { status, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  };
  return counter;
}

test("classifier: a structured VALIDATION_REQUIRED is recoverable, a ToS violation stays terminal", () => {
  assert.equal(isAntigravityAccountVerificationRequired("agy", REASON_ONLY_BODY), true);
  assert.equal(isAntigravityAccountVerificationRequired("antigravity", VALIDATION_BODY), true);
  assert.equal(isAntigravityAccountVerificationRequired("gemini", REASON_ONLY_BODY), false);
  assert.equal(isAntigravityAccountVerificationRequired("agy", TOS_BODY), false);
  assert.equal(
    classifyProviderError(403, REASON_ONLY_BODY, "agy"),
    PROVIDER_ERROR_TYPES.PROJECT_ROUTE_ERROR,
    "agy used to classify this as FORBIDDEN, which bans the connection"
  );
  assert.equal(
    classifyProviderError(403, TOS_BODY, "agy"),
    PROVIDER_ERROR_TYPES.ACCOUNT_DEACTIVATED
  );
});

test("executor envelope tags the challenge without leaking the verification link", () => {
  for (const body of [VALIDATION_BODY, REASON_ONLY_BODY]) {
    const envelope = buildAntigravityUpstreamError(403, "Forbidden", body);
    assert.equal(envelope.error.code, "account_verification_required");
  }
  assert.notEqual(
    buildAntigravityUpstreamError(403, "Forbidden", TOS_BODY).error.code,
    "account_verification_required"
  );
  assert.notEqual(
    buildAntigravityUpstreamError(
      403,
      "Forbidden",
      JSON.stringify({ error: { code: 403, message: "The caller does not have permission" } })
    ).error.code,
    "account_verification_required"
  );
});

test("chat: a verification 403 pauses the connection, keeps it active and routes to a sibling", async () => {
  const pending = await makeConn("agy", 1);
  const sibling = await makeConn("agy", 2);
  const counter = stubCloudCode(403, REASON_ONLY_BODY);

  const response = await handleChat(
    buildRequest({
      body: {
        model: `agy/${MODEL}`,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      },
    })
  );
  assert.equal(response.status, 403);
  assert.ok(counter.generations >= 1);

  for (const id of [pending, sibling]) {
    const r = await row(id);
    assert.equal(r.isActive, true, "a verification challenge must never deactivate");
    assert.notEqual(r.testStatus, "banned");
    assert.equal(r.lastErrorType, "account_verification_required");
    assert.ok(pausedFor(r) > DAY_MS - 60_000, "expected a ~24h routing pause");
  }
  assert.equal(await selectedConnection("agy", pending), undefined);
});

test("account fallback pauses a structured agy verification challenge and moves on", async () => {
  const pending = await makeConn("agy", 1);
  const sibling = await makeConn("agy", 2);
  assert.equal(await selectedConnection("agy", pending), pending);

  const decision = await markAccountUnavailable(
    pending,
    403,
    "Antigravity upstream error (403): Permission denied",
    "agy",
    MODEL,
    null,
    { structuredError: { code: "account_verification_required" } }
  );

  assert.equal(decision.shouldFallback, true);
  const r = await row(pending);
  assert.equal(r.isActive, true);
  assert.equal(r.testStatus, "active");
  assert.equal(r.lastErrorType, "account_verification_required");
  assert.ok(pausedFor(r) > DAY_MS - 60_000);
  assert.equal(await selectedConnection("agy", pending), undefined);
  assert.equal(await selectedConnection("agy", pending, sibling), sibling);
});

test("a conclusive passing connection test lifts the pause; a quota cooldown is preserved", async () => {
  const pending = await makeConn("antigravity", 1);
  await markAccountUnavailable(
    pending,
    403,
    "Verify your account to continue.",
    "antigravity",
    MODEL,
    null,
    {}
  );
  assert.equal(await selectedConnection("antigravity", pending), undefined);

  stubCloudCode(200, 'data: {"response":{"candidates":[]}}\n\n');
  assert.equal((await testSingleConnection(pending)).valid, true);
  const cleared = await row(pending);
  assert.ok(!(pausedFor(cleared) > 0), "the passing probe must lift the verification pause");
  assert.equal(await selectedConnection("antigravity", pending), pending);

  // A cooldown that is not the verification pause stays: the probe does not prove quota.
  const quotaCooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await providersDb.updateProviderConnection(pending, {
    rateLimitedUntil: quotaCooldown,
    lastErrorType: "quota_exhausted",
  });
  assert.equal((await testSingleConnection(pending)).valid, true);
  assert.equal((await row(pending)).rateLimitedUntil, quotaCooldown);
});
