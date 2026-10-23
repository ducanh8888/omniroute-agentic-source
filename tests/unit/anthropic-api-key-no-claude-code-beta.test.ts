import test from "node:test";
import assert from "node:assert/strict";

const { ANTHROPIC_BETA_API_KEY, ANTHROPIC_BETA_FULL } =
  await import("../../open-sse/config/anthropicHeaders.ts");

const tokens = (header: string) => header.split(",").map((s) => s.trim());

test("#15942 API-key beta header does not claim Claude Code traffic", () => {
  assert.ok(!tokens(ANTHROPIC_BETA_API_KEY).includes("claude-code-20250219"));
  assert.ok(!tokens(ANTHROPIC_BETA_API_KEY).includes("oauth-2025-04-20"));
});

test("#15942 OAuth beta header still carries the Claude Code beta", () => {
  assert.ok(tokens(ANTHROPIC_BETA_FULL).includes("claude-code-20250219"));
});

test("claude-sonnet-5-5-medium resolves to the base model with reasoning_effort=medium", async () => {
  const { applyClaudeEffortVariant } = await import(
    "../../open-sse/handlers/chatCore/claudeEffortVariant.ts"
  );
  const body: Record<string, unknown> = { model: "claude-sonnet-5-5-medium" };
  const out = applyClaudeEffortVariant({
    provider: "anthropic",
    effectiveModel: "claude-sonnet-5-5-medium",
    body,
    sourceFormat: "openai",
  });
  assert.equal(out.effectiveModel, "claude-sonnet-5-5");
  assert.equal(body.reasoning_effort, "medium");
});
