import test from "node:test";
import assert from "node:assert/strict";

import { getModelsByProviderId } from "../../open-sse/config/providerModels.ts";
import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import { getPricingForModel } from "../../src/shared/constants/pricing.ts";

// The live Codex catalog offers every GPT-6.1/6.2/6.3 family at low..ultra.
const MODELS = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra"];
const EFFORTS = ["ultra", "max", "xhigh", "high", "medium", "low"] as const;

test.after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  resetDbInstance();
});

function transform(model: string, body: Record<string, unknown>) {
  return new CodexExecutor().transformRequest(model, { model, input: [], ...body }, false, {
    requestEndpointPath: "/responses",
  });
}

test("Codex registers GPT-6.1/6.2/6.3 with their effort variants", () => {
  for (const provider of ["codex", "codex-app-server"]) {
    const models = getModelsByProviderId(provider);
    for (const model of MODELS) {
      const ids = [model, ...EFFORTS.map((effort) => `${model}-${effort}`)];
      assert.deepEqual(
        models.filter((entry) => ids.includes(entry.id)).map((entry) => entry.id),
        ids,
        `${provider}/${model}`
      );
      for (const id of ids) {
        const entry = models.find((candidate) => candidate.id === id);
        assert.equal(entry.contextLength, 872000, id);
        assert.equal(entry.targetFormat, "openai-responses", id);
        assert.ok(getPricingForModel("cx", id), `pricing ${id}`);
      }
    }
  }
});

test("GPT-6.1/6.2/6.3 effort aliases reach Codex as the base model", () => {
  for (const model of MODELS) {
    for (const effort of EFFORTS) {
      const result = transform(`${model}-${effort}`, {});
      assert.equal(result.model, model, `${model}-${effort}`);
      assert.equal(result.reasoning.effort, effort === "ultra" ? "max" : effort, effort);
    }
  }
});

test("Explicit max reasoning is not clamped to xhigh for GPT-6.3 Astra", () => {
  assert.equal(
    transform("gpt-6.3-astra", { reasoning: { effort: "max" } }).reasoning.effort,
    "max"
  );
  assert.equal(
    transform("gpt-6.2-sol", { reasoning: { effort: "ultra" } }).reasoning.effort,
    "max"
  );
});
