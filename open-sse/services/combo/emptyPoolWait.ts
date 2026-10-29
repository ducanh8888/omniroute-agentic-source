/**
 * emptyPoolWait.ts — wait out a transiently empty combo pool before giving up.
 *
 * The cooldown-aware retry in comboAttemptLoop only runs once at least one
 * target reached dispatch. When every target is excluded *before* dispatch
 * (e.g. the only model just returned 429 and its fallback is quota-cached as
 * unavailable), target resolution ends the request immediately, so a short
 * rate-limit window becomes a hard failure for the client. This helper reuses
 * the operator's `comboCooldownWait` budget to sleep and re-resolve the pool a
 * bounded number of times instead.
 */

import { waitForCooldownAwareRetry } from "../../../src/sse/services/cooldownAwareRetry.ts";
import type { ComboCooldownWaitSettings } from "../../../src/lib/resilience/settings.ts";
import type { ResolveComboTargetPipelineResult } from "./targetResolution.ts";
import { COMBO_POOL_EMPTY_HEADER } from "./pinRecovery.ts";

/** Wait used when the empty-pool response carries no Retry-After hint. */
export const EMPTY_POOL_DEFAULT_WAIT_MS = 15_000;
/** Never poll faster than this, even when Retry-After says "1s". */
export const EMPTY_POOL_MIN_WAIT_MS = 2_000;

type Logger = { info?: (tag: string, msg: string) => void };

/** True when target resolution left nothing to dispatch for a transient reason. */
export function isTransientlyEmptyPool(result: ResolveComboTargetPipelineResult): boolean {
  if ("earlyResponse" in result) {
    return (
      result.earlyResponse.status === 503 &&
      result.earlyResponse.headers.get(COMBO_POOL_EMPTY_HEADER) === "1"
    );
  }
  return false;
}

/** Wait derived from Retry-After, clamped to [min, maxWaitMs] and the remaining budget. */
export function emptyPoolWaitMs(
  result: ResolveComboTargetPipelineResult,
  settings: Pick<ComboCooldownWaitSettings, "maxWaitMs">,
  budgetLeftMs: number
): number {
  const header = "earlyResponse" in result ? result.earlyResponse.headers.get("Retry-After") : null;
  const hinted = header && Number.isFinite(Number(header)) ? Number(header) * 1000 : NaN;
  const base = Number.isFinite(hinted) && hinted > 0 ? hinted : EMPTY_POOL_DEFAULT_WAIT_MS;
  return Math.min(Math.max(base, EMPTY_POOL_MIN_WAIT_MS), settings.maxWaitMs, budgetLeftMs);
}

/**
 * Re-run `resolve` while the pool is transiently empty, within the cooldown
 * budget. Returns the last resolution (dispatchable, or the final 503).
 */
export async function waitOutEmptyComboPool(
  first: ResolveComboTargetPipelineResult,
  resolve: () => Promise<ResolveComboTargetPipelineResult>,
  settings: ComboCooldownWaitSettings,
  signal: AbortSignal | null | undefined,
  log: Logger,
  comboName: string,
  wait: (ms: number, signal?: AbortSignal | null) => Promise<boolean> = waitForCooldownAwareRetry
): Promise<ResolveComboTargetPipelineResult> {
  let result = first;
  if (!settings.enabled) return result;
  let budgetLeftMs = settings.budgetMs;
  for (let attempt = 0; attempt < settings.maxAttempts; attempt++) {
    if (!isTransientlyEmptyPool(result) || budgetLeftMs <= 0) return result;
    const waitMs = emptyPoolWaitMs(result, settings, budgetLeftMs);
    if (waitMs <= 0) return result;
    log.info?.(
      "COMBO",
      `${comboName}: every target excluded before dispatch — waiting ${Math.round(waitMs / 1000)}s then re-resolving (attempt ${attempt + 1}/${settings.maxAttempts})`
    );
    const completed = await wait(waitMs, signal);
    if (!completed) return result;
    budgetLeftMs -= waitMs;
    result = await resolve();
  }
  return result;
}
