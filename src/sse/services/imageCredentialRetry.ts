import { classify429 } from "@omniroute/open-sse/services/antigravity429Engine.ts";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

import { runWithCallLogConnectionContext } from "@/lib/usage/callLogApiKeyContext";

import { getProviderCredentialsWithQuotaPreflight } from "./auth";
import { checkAndRefreshToken } from "./tokenRefresh";
import * as log from "../utils/logger";

interface ImageGenerationResult {
  success: boolean;
  status?: number;
  error?: unknown;
  data?: unknown;
  // #8307: opt-in signal a provider handler can set (via
  // saveImageErrorResult's `retryable` option) when a non-401 failure is
  // still account-specific — e.g. a ChatGPT account that can run Codex but
  // lacks access to the requested image model and returns a specific 400.
  // Only honored together with a connectionId, same as the existing 401 path,
  // so providers that never set it keep the original 401-only fallback
  // behavior unchanged.
  retryable?: boolean;
  submissionState?: "ambiguous" | "definitive-failure";
}

interface ImageCredentialRetryOptions {
  provider: string;
  requestedModel: string | null;
  credentials: any;
  execute: (credentials: any) => Promise<ImageGenerationResult>;
  // Injectable so unit tests can drive multi-account fallback deterministically
  // without a live DB-backed credential store; production always uses the real
  // getProviderCredentialsWithQuotaPreflight-backed selectNextCredentials below.
  selectNextCredentials?: (
    provider: string,
    requestedModel: string | null,
    excludedConnectionIds: Set<string>
  ) => Promise<any>;
}

interface ImageCredentialRetryResult {
  credentials: any;
  result: ImageGenerationResult;
}

function connectionIdOf(credentials: any): string | null {
  const connectionId = credentials?.connectionId;
  return typeof connectionId === "string" && connectionId.trim().length > 0
    ? connectionId.trim()
    : null;
}

function isCredentialSentinel(credentials: any): boolean {
  return Boolean(credentials?.allRateLimited || credentials?.allExpired);
}

/**
 * Image generation is non-idempotent, so account rotation stays deliberately
 * narrower than chat failover. Antigravity's explicit exhausted-quota signal
 * is safe to retry on another account; an ordinary 429 is not evidence that a
 * different account helps and must not cause account rotation.
 */
export function isAntigravityImageQuotaExhausted(
  provider: string,
  result: ImageGenerationResult
): boolean {
  if (provider !== "antigravity" || Number(result.status) !== 429) return false;

  let errorText = "";
  try {
    errorText =
      typeof result.error === "string" ? result.error : JSON.stringify(result.error ?? "");
  } catch {
    return false;
  }

  return classify429(errorText) === "quota_exhausted";
}

async function defaultSelectNextCredentials(
  provider: string,
  requestedModel: string | null,
  excludedConnectionIds: Set<string>
) {
  return getProviderCredentialsWithQuotaPreflight(provider, null, null, requestedModel, {
    excludeConnectionIds: Array.from(excludedConnectionIds),
  });
}

/**
 * Keep image requests on the same credential lifecycle as chat requests.
 *
 * Each connection is attempted at most once. A refresh failure or upstream 401
 * excludes only that connection for the current request; it does not mutate the
 * account into a terminal state because another request may refresh it normally.
 */
export async function executeImageWithCredentialFallback({
  provider,
  requestedModel,
  credentials,
  execute,
  selectNextCredentials = defaultSelectNextCredentials,
}: ImageCredentialRetryOptions): Promise<ImageCredentialRetryResult> {
  // Local/no-auth image providers intentionally have no credential row. They
  // still need one direct attempt, but there is no account identity to refresh
  // or rotate after a 401.
  if (!credentials) {
    return { credentials, result: await execute(credentials) };
  }

  const excludedConnectionIds = new Set<string>();
  let currentCredentials = credentials;
  let lastCredentials = credentials;
  let lastResult: ImageGenerationResult | null = null;

  while (currentCredentials && !isCredentialSentinel(currentCredentials)) {
    const connectionId = connectionIdOf(currentCredentials);
    if (connectionId && excludedConnectionIds.has(connectionId)) break;
    if (connectionId) excludedConnectionIds.add(connectionId);

    try {
      currentCredentials = await checkAndRefreshToken(provider, currentCredentials);
    } catch (error) {
      log.warn("IMAGE", "Credential refresh failed; trying another image-provider account", {
        provider,
        connectionId,
        error: sanitizeErrorMessage(error instanceof Error ? error : new Error(String(error))),
      });
      if (!connectionId) throw error;
      currentCredentials = await selectNextCredentials(
        provider,
        requestedModel,
        excludedConnectionIds
      );
      continue;
    }

    lastCredentials = currentCredentials;
    const attemptCredentials = currentCredentials;
    lastResult = await runWithCallLogConnectionContext(connectionIdOf(attemptCredentials), () =>
      execute(attemptCredentials)
    );
    const shouldTryAnotherAccount =
      lastResult.submissionState !== "ambiguous" &&
      (Number(lastResult.status) === 401 ||
        lastResult.retryable === true ||
        isAntigravityImageQuotaExhausted(provider, lastResult));
    if (lastResult.success || !shouldTryAnotherAccount || !connectionId) {
      return { credentials: lastCredentials, result: lastResult };
    }

    log.warn("IMAGE", "Image provider rejected credentials; trying another account", {
      provider,
      connectionId,
    });
    currentCredentials = await selectNextCredentials(
      provider,
      requestedModel,
      excludedConnectionIds
    );
  }

  return {
    credentials: lastCredentials,
    result: lastResult || {
      success: false,
      status: 401,
      error: "Authentication failed for all eligible image-provider accounts",
    },
  };
}

interface ImageFanOutOptions extends ImageCredentialRetryOptions {
  count: number;
}

/**
 * Run `count` single-image requests, starting each one on a different account
 * when enough accounts are eligible, so one account's quota does not carry the
 * whole batch. Each slot keeps its own credential fallback. Slots that fail are
 * dropped when at least one succeeds; the first failure is returned otherwise.
 */
export async function executeImageFanOutAcrossAccounts({
  provider,
  requestedModel,
  credentials,
  execute,
  count,
  selectNextCredentials = defaultSelectNextCredentials,
}: ImageFanOutOptions): Promise<ImageCredentialRetryResult> {
  if (count <= 1 || !credentials || isCredentialSentinel(credentials)) {
    return executeImageWithCredentialFallback({
      provider,
      requestedModel,
      credentials,
      execute,
      selectNextCredentials,
    });
  }

  const startCredentials: any[] = [credentials];
  const used = new Set<string>();
  const firstId = connectionIdOf(credentials);
  if (firstId) used.add(firstId);
  while (startCredentials.length < count) {
    const next = await selectNextCredentials(provider, requestedModel, used);
    const nextId = connectionIdOf(next);
    if (!next || isCredentialSentinel(next) || !nextId || used.has(nextId)) break;
    used.add(nextId);
    startCredentials.push(next);
  }

  const slots = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      executeImageWithCredentialFallback({
        provider,
        requestedModel,
        credentials: startCredentials[index % startCredentials.length],
        execute,
        selectNextCredentials,
      })
    )
  );

  const succeeded = slots.filter((slot) => slot.result.success);
  if (succeeded.length === 0) {
    return slots.find((slot) => slot.result.submissionState === "ambiguous") ?? slots[0];
  }
  if (succeeded.length < slots.length) {
    log.warn("IMAGE", "Some fanned-out image requests failed; returning the successful ones", {
      provider,
      requested: count,
      succeeded: succeeded.length,
    });
  }

  const successfulSlots: number[] = [];
  const failures: Array<{ index: number; status: number; submission_ambiguous: boolean }> = [];
  const images = slots.flatMap((slot, index) => {
    if (!slot.result.success) {
      failures.push({
        index,
        status: slot.result.status ?? 500,
        submission_ambiguous: slot.result.submissionState === "ambiguous",
      });
      return [];
    }
    const data = (slot.result.data as { data?: unknown[] } | undefined)?.data;
    if (!Array.isArray(data)) return [];
    successfulSlots.push(...data.map(() => index));
    return data;
  });
  const first = succeeded[0];
  return {
    credentials: first.credentials,
    result: {
      ...first.result,
      data: {
        ...(first.result.data as Record<string, unknown>),
        data: images,
        ...(failures.length
          ? {
              partial_completion: {
                requested_count: count,
                successful_slots: successfulSlots,
                failures,
              },
            }
          : {}),
      },
    },
  };
}
