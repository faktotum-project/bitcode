import test from "node:test";
import assert from "node:assert/strict";
import { dependencyReport, localRecommendationReport, modelReport, sandboxReport } from "../src/diagnostics.mjs";
import { doctorLines } from "../src/commands/doctor.mjs";

test("modelReport resolves active model context window and capabilities", () => {
  const prior = process.env.BITCODE_MODEL;
  delete process.env.BITCODE_MODEL;
  try {
    const def = modelReport({});
    assert.equal(def.ok, true);
    assert.equal(def.spec, "anthropic/claude-sonnet-4-6");
    assert.equal(def.local, false);
    assert.equal(def.contextWindow, 200_000);
    assert.equal(def.maxOutputTokens, 64_000);
    assert.equal(def.capabilities.caching, true);
    assert.equal(def.summary, "200k ctx · tools · img · reason · cache");

    const gpt41 = modelReport({}, { cliModel: "openai/gpt-4.1" });
    assert.equal(gpt41.ok, true);
    assert.equal(gpt41.contextWindow, 1_047_576);
    assert.equal(gpt41.summary, "1M ctx · tools · img · cache");

    const local = modelReport(
      { model: "ollama/qwen3:8b", providers: { ollama: { numCtx: 16_384, maxOutputTokens: 4096 } } },
    );
    assert.equal(local.ok, true);
    assert.equal(local.local, true);
    assert.equal(local.contextWindow, 16_384);
    assert.equal(local.maxOutputTokens, 4096);
    assert.equal(local.summary, "16k ctx · tools · reason");

    const bad = modelReport({ model: "no-such-provider/m" });
    assert.equal(bad.ok, false);
    assert.equal(bad.spec, "no-such-provider/m");
    assert.match(bad.error, /unknown provider/);
    assert.equal(bad.capabilities, null);
    assert.equal(bad.summary, "");
  } finally {
    if (prior !== undefined) process.env.BITCODE_MODEL = prior;
  }
});

test("dependencyReport and sandboxReport return structured diagnostics", () => {
  const deps = dependencyReport({});
  assert.ok(Array.isArray(deps) && deps.length >= 2);
  assert.ok(deps.some((d) => d.name === "git"));
  const sandbox = sandboxReport();
  assert.equal(typeof sandbox.available, "boolean");
});

test("localRecommendationReport and doctorLines surface hardware recommendations", () => {
  const rec = localRecommendationReport({ ramGb: 16, vramGb: 8, installedModels: ["ollama/qwen3:8b"] });
  assert.equal(rec.tier, "16GB");
  assert.equal(rec.recommended.spec, "ollama/qwen3:8b");
  assert.match(rec.summary, /ollama\/qwen3:8b/);
  const lines = doctorLines({}, { toolCount: 5, localRecommendation: rec });
  assert.ok(lines.some((line) => line.includes("local rec") && line.includes("ollama/qwen3:8b")));
});
