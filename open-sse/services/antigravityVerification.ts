/**
 * Antigravity / Google Cloud Code `403 VALIDATION_REQUIRED` ("Verify your account to
 * continue"): the account is not dead, but every request fails until the operator completes
 * Google's verification in a browser. Retrying it burns a request per selection and keeps the
 * combo stuck on it, so the connection is paused for a day (via rateLimitedUntil) and the
 * combo moves on. A conclusive passing connection test lifts the pause early.
 *
 * Ported from upstream ab680ebf (which keeps the pause in providerSpecificData next to the
 * captured verification link); this fork has no verification-link capture, so the pause is a
 * plain connection cooldown tagged with lastErrorType = ANTIGRAVITY_VERIFICATION_REQUIRED_CODE.
 */

/** error.code of the executor's client envelope, and lastErrorType of a paused connection. */
export const ANTIGRAVITY_VERIFICATION_REQUIRED_CODE = "account_verification_required";

export const ANTIGRAVITY_VERIFICATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export function isAntigravityVerificationChallenge(
  provider: string | null | undefined,
  status: number,
  code: unknown
): boolean {
  return (
    status === 403 &&
    code === ANTIGRAVITY_VERIFICATION_REQUIRED_CODE &&
    (provider === "antigravity" || provider === "agy")
  );
}

/** True when the connection's active cooldown is the verification pause. */
export function isAntigravityVerificationPause(connection: { lastErrorType?: unknown }): boolean {
  return connection.lastErrorType === ANTIGRAVITY_VERIFICATION_REQUIRED_CODE;
}
