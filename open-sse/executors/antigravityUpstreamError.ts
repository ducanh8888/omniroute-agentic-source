/**
 * Build a sanitized OpenAI-style error body for a non-ok Antigravity/agy upstream
 * response (#3229).
 *
 * The non-streaming executor path previously fed 4xx/5xx responses into the SSE
 * collector, which produced a synthetic `{"object":"chat.completion","content":""}`
 * success envelope — masking the real error. Route non-ok responses through
 * `buildErrorBody` instead so the client sees a proper error (hard rule #12).
 */
import { buildErrorBody } from "../utils/error.ts";
import {
  isAntigravityAccountVerificationRequired,
  isGeoBlockedError,
} from "../services/errorClassifier.ts";
import { ANTIGRAVITY_VERIFICATION_REQUIRED_CODE } from "../services/antigravityVerification.ts";
import { ANTIGRAVITY_REQUEST_REFUSAL_CODE } from "../services/antigravity429Guard.ts";
import { parseDetailedRetryHintFromJsonBody } from "../services/retryAfterJson.ts";

// The dashboard "Test Connection" for antigravity only probes the OAuth userinfo
// endpoint (https://www.googleapis.com/oauth2/v1/userinfo), which is NOT
// geo-restricted — so a green tick does not prove the model path works. Spell
// this out in the geo-block message so operators stop chasing accounts.
const GEO_BLOCKED_HINT =
  "The Cloud Code API is not offered from this server's current egress location " +
  '("User location is not supported for the API use."). This is not an account ' +
  "problem: the connection test only validates the Google OAuth token and does not " +
  "call the model API. Route antigravity/agy egress through a proxy in a " +
  "supported region (e.g. US/EU) or use a different provider.";

/**
 * Extract the real upstream error message (e.g. Google's Gemini-dialect field-path
 * rejection) from a parsed Antigravity `upstream_details`-shaped body, so callers can
 * surface it directly in `error.message` instead of only nesting it under
 * `upstream_details` — the generic `parseUpstreamError()` re-parser used by the shared
 * chatCore failure path only reads the outer `error.message` (#13591).
 */
function extractUpstreamMessage(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const err = (details as { error?: { message?: unknown } }).error;
  const msg = err && typeof err.message === "string" ? err.message : null;
  return msg && msg.trim() ? msg.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasQuotaDetail(detail: unknown): boolean {
  const record = asRecord(detail);
  const type = record?.["@type"];
  const reason = record?.reason;
  return (
    (typeof type === "string" && /(?:^|\/)google\.rpc\.QuotaFailure$/.test(type)) ||
    (typeof reason === "string" && /quota|rate_limit|capacity|credit/i.test(reason))
  );
}

function hasQuotaHeader(headers: Headers | undefined): boolean {
  return Boolean(
    headers?.get("retry-after") ||
    headers?.get("x-ratelimit-reset") ||
    headers?.get("x-ratelimit-reset-after") ||
    headers?.get("x-ratelimit-remaining") === "0"
  );
}

function hasQuotaRetryHint(body: string): boolean {
  try {
    return Boolean(parseDetailedRetryHintFromJsonBody(body, Number.MAX_SAFE_INTEGER));
  } catch {
    // Keep the existing classification when malformed metadata cannot be interpreted.
    return true;
  }
}

/**
 * A Cloud Code 429/409 that carries only the generic "Resource has been exhausted
 * (e.g. check quota)" boilerplate — no retry hint, no quota detail, no rate-limit
 * header — is a refusal of this request, not evidence that the account is out of
 * quota. It is tagged so the routing layers do not cool the account/model for it.
 */
function isDetailFreeRefusal(
  status: number,
  body: unknown,
  rawBody: string,
  headers?: Headers
): boolean {
  if (status !== 429 && status !== 409) return false;
  const error = asRecord(asRecord(body)?.error);
  // Match the specific Cloud Code boilerplate. Other 429s and ordinary 409
  // conflicts can look similar but carry their own routing semantics.
  if (
    error?.status !== "RESOURCE_EXHAUSTED" ||
    typeof error.message !== "string" ||
    !/^Resource has been exhausted \(e\.g\. check quota\)\.?$/i.test(error.message.trim())
  ) {
    return false;
  }
  return (
    !hasQuotaHeader(headers) &&
    !hasQuotaDetail(error) &&
    !(Array.isArray(error.details) && error.details.some(hasQuotaDetail)) &&
    !hasQuotaRetryHint(rawBody)
  );
}

export function buildAntigravityUpstreamError(
  status: number,
  statusText: string,
  rawBody: string,
  headers?: Headers
) {
  let upstreamDetails: unknown;
  try {
    upstreamDetails = JSON.parse(rawBody);
  } catch {
    // upstream body is not JSON (e.g. HTML error page) — omit structured details
  }
  const suffix = statusText ? `: ${statusText}` : "";
  if (isGeoBlockedError(rawBody)) {
    return buildErrorBody(
      status,
      `Antigravity upstream error (${status})${suffix}. ${GEO_BLOCKED_HINT}`,
      upstreamDetails
    );
  }
  const upstreamMessage = extractUpstreamMessage(upstreamDetails);
  const message = upstreamMessage
    ? `Antigravity upstream error (${status}): ${upstreamMessage}`
    : `Antigravity upstream error (${status})${suffix}`;
  const classification = isDetailFreeRefusal(status, upstreamDetails, rawBody, headers)
    ? { code: ANTIGRAVITY_REQUEST_REFUSAL_CODE, type: "invalid_request_error" }
    : status === 403 && isAntigravityAccountVerificationRequired("antigravity", rawBody)
      ? { code: ANTIGRAVITY_VERIFICATION_REQUIRED_CODE }
      : undefined;
  return buildErrorBody(status, message, upstreamDetails, classification);
}
