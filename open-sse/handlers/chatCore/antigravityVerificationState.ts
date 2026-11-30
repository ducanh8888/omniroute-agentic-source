import {
  ANTIGRAVITY_VERIFICATION_COOLDOWN_MS,
  ANTIGRAVITY_VERIFICATION_REQUIRED_CODE,
} from "../../services/antigravityVerification.ts";
import { excludeConnectionForCooldown } from "./connectionCooldown.ts";

/**
 * Pause an Antigravity connection that answered `403 VALIDATION_REQUIRED`: keep it active
 * (never banned) but out of routing until the operator verifies the account and a connection
 * test passes, or the pause expires. Probe-origin failures only record the error (#9817).
 */
export async function pauseAntigravityConnectionForVerification(params: {
  connectionId: string;
  statusCode: number;
}): Promise<void> {
  if (!params.connectionId || params.connectionId === "noauth") return;
  await excludeConnectionForCooldown({
    connectionId: params.connectionId,
    errorType: ANTIGRAVITY_VERIFICATION_REQUIRED_CODE,
    message: "Antigravity account verification required",
    statusCode: params.statusCode,
    cooldownMs: ANTIGRAVITY_VERIFICATION_COOLDOWN_MS,
    skipCooldownForProbe: true,
    label: "requires account verification",
    suffix: "verify the Google account, then test the connection to resume routing",
  });
}
