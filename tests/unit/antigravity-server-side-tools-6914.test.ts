// #6914 (revised by #8098 protocol fidelity): the real Antigravity client does NOT
// synthesize an `includeServerSideToolInvocations` flag on toolConfig, so OmniRoute must
// not either — sending a flag the native client never sends breaks protocol fidelity.
// When tools are present the request still carries `functionCallingConfig.mode = "VALIDATED"`
// (and NO synthetic server-side flag); when no tools are present toolConfig stays absent.
// Server-side tool-call cloaking is covered separately by
// antigravity-tool-cloak-server-side-invocations.test.ts. Lives in its own file (not
// executor-antigravity.test.ts) because that suite is frozen at the test-file-size cap.
import { test } from "node:test";
import assert from "node:assert/strict";

import { AntigravityExecutor } from "../../open-sse/executors/antigravity.ts";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.ts";

test("AntigravityExecutor.transformRequest sets VALIDATED mode without a synthetic server-side flag when tools are present", async () => {
  const executor = new AntigravityExecutor();
  const body = {
    request: {
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
      tools: [{ functionDeclarations: [{ name: "search" }] }],
    },
  };

  const result = await executor.transformRequest("antigravity/gemini-3.1-pro", body, true, {
    projectId: "project-1",
  });

  if (result instanceof Response) throw new Error("Unexpected Response from transformRequest");
  assert.deepEqual(result.request.toolConfig, {
    functionCallingConfig: { mode: "VALIDATED" },
  });
});

test("AntigravityExecutor.transformRequest does not include a toolConfig when no tools", async () => {
  const executor = new AntigravityExecutor();
  const body = {
    request: {
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
    },
  };

  const result = await executor.transformRequest("antigravity/gemini-3.1-pro", body, true, {
    projectId: "project-1",
  });

  if (result instanceof Response) throw new Error("Unexpected Response from transformRequest");
  assert.equal(result.request.toolConfig, undefined);
});

const tools = [{ functionDeclarations: [{ name: "search" }] }];

for (const [model, mode, expected] of [
  ["claude-opus-5-5-high", "VALIDATED", undefined],
  ["claude-opus-5-5-high", "ANY", undefined],
  ["claude-opus-5-5-high", "NONE", "NONE"],
  ["claude-sonnet-4-6", "ANY", "VALIDATED"],
  ["gemini-3.1-pro", "ANY", "ANY"],
] as const) {
  test(`${model} ${mode} tool choice resolves to ${expected ?? "absent"}`, async () => {
    const executor = new AntigravityExecutor();
    const result = await executor.transformRequest(
      `antigravity/${model}`,
      {
        request: {
          contents: [{ role: "user", parts: [{ text: "Hello" }] }],
          tools,
          toolConfig: { functionCallingConfig: { mode } },
        },
      },
      true,
      { projectId: "project-1" }
    );
    if (result instanceof Response) throw new Error("Unexpected Response");
    assert.equal(result.request.toolConfig?.functionCallingConfig?.mode, expected);
  });
}

for (const format of [
  { type: "json_object" },
  {
    type: "json_schema",
    json_schema: { schema: { type: "object", properties: { ok: { type: "boolean" } } } },
  },
]) {
  for (const withTools of [false, true]) {
    test(`Claude 5.5 ${format.type} with tools=${withTools} becomes an instruction`, async () => {
      const model = "claude-opus-5-5-high";
      const translated = openaiToAntigravityRequest(
        model,
        {
          messages: [{ role: "user", content: "Hello" }],
          response_format: format,
          ...(withTools
            ? {
                tools: [
                  {
                    type: "function",
                    function: { name: "search", parameters: { type: "object" } },
                  },
                ],
              }
            : {}),
        },
        false,
        { projectId: "project-1" }
      );
      assert.equal(translated.request.generationConfig.responseSchema, undefined);
      assert.equal(translated.request.generationConfig.responseMimeType, undefined);
      assert.equal(translated.request.toolConfig, undefined);
      assert.match(JSON.stringify(translated.request.contents), /respond with valid JSON/);
      const executor = new AntigravityExecutor();
      const result = await executor.transformRequest(`antigravity/${model}`, translated, false, {
        projectId: "project-1",
      });
      if (result instanceof Response) throw new Error("Unexpected Response");
      assert.equal(result.request.toolConfig, undefined);
      assert.match(JSON.stringify(result.request.contents), /respond with valid JSON/);
    });
  }
}

test("ordinary Gemini and Claude retain native JSON schema configuration", () => {
  for (const model of ["gemini-3.1-pro", "claude-sonnet-4-6"]) {
    const translated = openaiToAntigravityRequest(
      model,
      {
        messages: [{ role: "user", content: "Hello" }],
        response_format: {
          type: "json_schema",
          json_schema: { schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        },
      },
      false,
      { projectId: "project-1" }
    );
    assert.equal(translated.request.generationConfig.responseMimeType, "application/json");
    assert.ok(translated.request.generationConfig.responseSchema);
  }
});
