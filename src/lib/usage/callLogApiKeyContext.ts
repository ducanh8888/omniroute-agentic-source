import { AsyncLocalStorage } from "node:async_hooks";

export interface CallLogApiKeyContext {
  apiKeyId: string | null;
  apiKeyName: string | null;
  // Connection that served the current attempt. Set by per-attempt wrappers
  // (image credential fallback) so provider handlers that write their own
  // call logs still record which account was used.
  connectionId?: string | null;
}

const callLogApiKeyContext = new AsyncLocalStorage<CallLogApiKeyContext>();

/**
 * Bind API-key attribution to every call log emitted by one request.
 *
 * Modal handlers fan out into provider-specific helpers that write their own
 * call logs. Request-scoped storage keeps that attribution available without
 * threading identity parameters through every provider handler.
 */
export function runWithCallLogApiKeyContext<TResult>(
  context: CallLogApiKeyContext,
  callback: () => TResult
): TResult {
  // Keep a connection bound by an outer per-attempt wrapper.
  const current = callLogApiKeyContext.getStore();
  return callLogApiKeyContext.run(
    { connectionId: current?.connectionId ?? null, ...context },
    callback
  );
}

export function getCallLogApiKeyContext(): CallLogApiKeyContext | null {
  return callLogApiKeyContext.getStore() ?? null;
}

/**
 * Bind the connection used by one provider attempt, keeping any API-key
 * attribution already bound for the request.
 */
export function runWithCallLogConnectionContext<TResult>(
  connectionId: string | null,
  callback: () => TResult
): TResult {
  const current = callLogApiKeyContext.getStore();
  return callLogApiKeyContext.run(
    {
      apiKeyId: current?.apiKeyId ?? null,
      apiKeyName: current?.apiKeyName ?? null,
      connectionId,
    },
    callback
  );
}
