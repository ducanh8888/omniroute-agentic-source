// Anthropic promo/Max credit refuses requests whose system prompt marks them as
// Claude Code (billing header line or the official CLI identity sentence) with
// 400 "credit balance is too low". The API-key anthropic path must strip both.
import test from "node:test";
import assert from "node:assert/strict";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import { stripClaudeCodeIdentityForApiKey } from "../../open-sse/executors/default/anthropicApiKeyIdentity.ts";

const billing = "x-anthropic-billing-header: cc_version=2.1.310.29f; cc_entrypoint=cli;";
const identity = "You are Claude Code, Anthropic's official CLI for Claude.";

test("array system: drops billing block, rewrites identity, keeps the rest", () => {
  const body = {
    system: [
      { type: "text", text: billing },
      { type: "text", text: identity, cache_control: { type: "ephemeral" } },
      { type: "text", text: "Project instructions stay." },
    ],
  };
  const out = stripClaudeCodeIdentityForApiKey(body) as { system: Array<Record<string, unknown>> };
  assert.equal(out.system.length, 2);
  assert.ok(!JSON.stringify(out.system).includes("x-anthropic-billing-header"));
  assert.ok(!JSON.stringify(out.system).includes("official CLI for Claude"));
  assert.deepEqual(out.system[0].cache_control, { type: "ephemeral" });
  assert.equal(out.system[1].text, "Project instructions stay.");
});

test("string system: drops billing line and rewrites identity", () => {
  const out = stripClaudeCodeIdentityForApiKey({ system: `${billing}\n${identity}\nKeep me.` }) as {
    system: string;
  };
  assert.ok(!out.system.includes("x-anthropic-billing-header"));
  assert.ok(!out.system.includes("official CLI for Claude"));
  assert.ok(out.system.includes("Keep me."));
});

test("DefaultExecutor applies it for provider anthropic only", () => {
  const mk = () => ({
    model: "claude-opus-5-5",
    max_tokens: 16,
    system: [{ type: "text", text: identity }],
    messages: [{ role: "user", content: "hi" }],
  });
  const a = new DefaultExecutor("anthropic").transformRequest("claude-opus-5-5", mk(), false, {
    apiKey: "sk-ant-test",
  }) as { system: Array<{ text: string }> };
  assert.ok(!a.system[0].text.includes("official CLI for Claude"));

  const o = new DefaultExecutor("openai").transformRequest("gpt-x", mk(), false, {
    apiKey: "sk-test",
  }) as { system: Array<{ text: string }> };
  assert.equal(o.system[0].text, identity);
});
