// #15942 follow-up — Anthropic refuses promotional / Max monthly API credit for
// traffic it classifies as Claude Code, and it classifies from the User-Agent
// (`claude-cli/...`) even when the claude-code beta is absent. The router sits
// between Claude Code and the Anthropic API, so it must not forward that UA on
// the API-key anthropic provider (a plain request with the same key succeeds).
import test from "node:test";
import assert from "node:assert/strict";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";

const CLAUDE_CODE_UA = "claude-cli/2.1.0 (external, cli)";

test("anthropic API-key requests never forward a Claude Code User-Agent", () => {
  const executor = new DefaultExecutor("anthropic");
  const headers = executor.buildHeaders(
    { apiKey: "sk-ant-test" },
    true,
    { "user-agent": CLAUDE_CODE_UA }
  ) as Record<string, string>;
  const uaValues = Object.entries(headers)
    .filter(([k]) => k.toLowerCase() === "user-agent")
    .map(([, v]) => v);
  assert.ok(uaValues.length > 0, "expected a User-Agent header");
  assert.ok(uaValues.every((v) => v === "omniroute"), `unexpected UA: ${uaValues.join(", ")}`);
});

test("other providers still see the client User-Agent", () => {
  const executor = new DefaultExecutor("openai");
  const headers = executor.buildHeaders(
    { apiKey: "sk-test" },
    true,
    { "user-agent": "some-client/1.0" }
  ) as Record<string, string>;
  assert.equal(headers["User-Agent"], "some-client/1.0");
});
