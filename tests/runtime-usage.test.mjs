import test from "node:test";
import assert from "node:assert/strict";
import { createEventBus, createRunContext } from "../src/runtime/events.mjs";

test("model.usage keeps only token counts and totals them per run", () => {
  const bus = createEventBus();
  const context = createRunContext({ bus });
  bus.emit(context, "run.started", { model: "mock/m" });
  bus.emit(context, "model.usage", { inputTokens: 1200, outputTokens: 80, prompt: "SECRET" });
  bus.emit(context, "model.usage", { inputTokens: 1500.4, outputTokens: 20 });
  const run = bus.snapshot().runs[context.runId];
  assert.equal(run.inputTokens, 1500);
  assert.equal(run.outputTokens, 100);
  assert.doesNotMatch(JSON.stringify(bus.replay(0)), /SECRET/);
});

test("model.usage tracks cached tokens and context.compacted records compaction metrics safely", () => {
  const bus = createEventBus();
  const context = createRunContext({ bus });
  bus.emit(context, "run.started", { model: "anthropic/claude-sonnet-4-6" });
  bus.emit(context, "model.usage", { inputTokens: 120, outputTokens: 40, cacheReadTokens: 2400, cacheWriteTokens: 800 });
  bus.emit(context, "model.usage", { inputTokens: 80, outputTokens: 30, cacheReadTokens: 3200 });
  bus.emit(context, "context.compacted", { beforeTokens: 9000, afterTokens: 2200, beforeCount: 14, afterCount: 5, secret: "LEAK" });
  const run = bus.snapshot().runs[context.runId];
  assert.equal(run.inputTokens, 80);
  assert.equal(run.outputTokens, 70);
  assert.equal(run.cacheReadTokens, 5600);
  assert.equal(run.cacheWriteTokens, 800);
  const compacted = bus.replay(0).find((e) => e.type === "context.compacted");
  assert.deepEqual(compacted.data, { beforeTokens: 9000, afterTokens: 2200, beforeCount: 14, afterCount: 5 });
});
