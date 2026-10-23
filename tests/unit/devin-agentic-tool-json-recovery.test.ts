import test from "node:test";
import assert from "node:assert/strict";

import {
  parseDevinToolRequest,
  parseToolJson,
} from "../../open-sse/executors/devin-agentic/toolParser.ts";

const tools = [
  {
    name: "write_file",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

const envelope =
  '{"name":"write_file","arguments":{"path":"stats.py","content":"def median(xs):\\n    return (s[n // 2 - 1] + s[n // 2]) / 2\\n"}}';

test("a stray closing brace after a complete tool object is recovered", () => {
  const tool = parseDevinToolRequest(`<tool>${envelope}}</tool>`, tools, "seed");
  assert.equal(tool?.name, "write_file");
  assert.equal(tool?.input.path, "stats.py");
  assert.match(String(tool?.input.content), /s\[n \/\/ 2 - 1\]/);
});

test("well-formed tool JSON parses unchanged", () => {
  assert.deepEqual(parseToolJson(envelope), JSON.parse(envelope));
});

test("truncated or malformed tool JSON is still rejected", () => {
  assert.throws(() => parseToolJson(envelope.slice(0, -1)), /not valid JSON/);
  assert.throws(() => parseToolJson('{"name": write_file}'), /not valid JSON/);
});

const terminalTools = [
  {
    name: "terminal",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" }, summary: { type: "string" } },
      required: ["command"],
    },
  },
];

test("recovers an unclosed envelope with a proxy_ prefixed name and trailing junk", () => {
  // Shape observed in production (agent_runtime#9): no </tool>, `proxy_` name, garbage tail.
  const raw =
    '<tool>{"name":"proxy_terminal","arguments":{"command":"git status","summary":"Check {braces}"}}玩彩神争霸';
  const tool = parseDevinToolRequest(raw, terminalTools, "seed");
  assert.equal(tool?.name, "terminal");
  assert.deepEqual(tool?.input, { command: "git status", summary: "Check {braces}" });
});

test("a truncated unclosed envelope is a repairable error, not plain text", () => {
  assert.throws(
    () => parseDevinToolRequest('<tool>{"name":"terminal","arguments":{"command":"ls"', terminalTools),
    (error: { code?: string }) => error.code === "invalid_tool_json"
  );
});

test("narrative before an unclosed envelope is rejected as mixed narrative", () => {
  assert.throws(
    () =>
      parseDevinToolRequest(
        'Running it now <tool>{"name":"terminal","arguments":{"command":"ls"}}',
        terminalTools
      ),
    (error: { code?: string }) => error.code === "mixed_tool_narrative"
  );
});

test("proxy_ prefix is only stripped when the unprefixed tool is declared", () => {
  assert.throws(
    () =>
      parseDevinToolRequest(
        '<tool>{"name":"proxy_unknown","arguments":{}}</tool>',
        terminalTools
      ),
    (error: { code?: string }) => error.code === "unknown_tool"
  );
});

test("text without a tool envelope is still a plain answer", () => {
  assert.equal(parseDevinToolRequest("All done: tests pass.", terminalTools), null);
});

test("detects summarizer refusals that claim client tools are unavailable", async () => {
  const { claimsMissingToolAccess } = await import(
    "../../open-sse/executors/devin-agentic/toolParser.ts"
  );
  // Verbatim refusals observed in production (agent_runtime#8).
  for (const text of [
    "I'm unable to continue because the required repository tool access is unavailable in this session.",
    "Unable to complete: the execution trace ended before the required report edit, detached test run, and commit.",
    "I'm unable to continue because the execution environment does not expose the required repository tools for inspecting the review.",
    "Unable to continue because the required repository review files and branch state could not be inspected in this session.",
    "The review requires repairs, but the prior trace contains no completed edits or test results.",
    // agentRT read-only audits after the live-session framing (2026-10-09).
    "I’m sorry, but I wasn’t able to complete the audit.",
    "I’m sorry, but I can’t complete the audit from the available read-only session context.",
    "The audit could not be completed because the inspection session ended before the remaining caller analysis was verified.",
  ]) {
    assert.equal(claimsMissingToolAccess(text), true, text);
  }
  for (const text of [
    "All 42 tests pass and the fix is committed as 3f2a1bc.",
    "Unable to reproduce the failure: the test passes on main and on this branch.",
    "The tool returned an error because the file is missing; I recreated it and reran the suite.",
  ]) {
    assert.equal(claimsMissingToolAccess(text), false, text);
  }
});

test("an unclosed <summary> report is detected; closed or absent envelopes are not", async () => {
  const { isUnclosedSummaryEnvelope } = await import(
    "../../open-sse/executors/devin-agentic/toolParser.ts"
  );
  assert.equal(isUnclosedSummaryEnvelope("<summary>\n## Overview\nThe task was to"), true);
  assert.equal(isUnclosedSummaryEnvelope("<summary>done</summary>"), false);
  assert.equal(isUnclosedSummaryEnvelope("Final answer with a <summary> word"), false);
});

test("several envelopes: the first valid one runs, the rest are dropped", () => {
  const raw =
    '<tool>{"name":"terminal","arguments":{"command":"git status"}}</tool>\n<tool>{"name":"terminal","arguments":{"command":"git log"}}</tool>';
  const tool = parseDevinToolRequest(raw, terminalTools, "seed");
  assert.equal(tool?.name, "terminal");
  assert.deepEqual(tool?.input, { command: "git status" });
});

test("several envelopes still fail when the first is invalid or follows narrative", () => {
  const second = '<tool>{"name":"terminal","arguments":{"command":"ls"}}</tool>';
  for (const raw of [`<tool>{"name":"nope","arguments":{}}</tool>${second}`, `Plan: ${second}${second}`]) {
    assert.throws(
      () => parseDevinToolRequest(raw, terminalTools),
      (error: { code?: string }) => error.code === "multiple_tool_requests"
    );
  }
});
