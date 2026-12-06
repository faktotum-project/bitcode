import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EVAL_SUITES,
  LOCAL_MODEL_PROFILES,
  formatEvalMarkdown,
  recommendLocalModel,
  runLocalModelEval,
} from "../src/local-evals.mjs";
import { createFailMockCallModel, createPassMockCallModel } from "../scripts/evals/local-models.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVAL_SCRIPT = path.join(REPO_ROOT, "scripts", "evals", "local-models.mjs");

test("EVAL_SUITES exposes the 4 required local eval tasks", () => {
  assert.deepEqual(
    EVAL_SUITES.map((s) => s.id),
    ["tool_call_schema", "argument_discipline", "short_coding", "finance_proposal"],
  );
  assert.ok(LOCAL_MODEL_PROFILES.length >= 6);
});

test("runLocalModelEval passes 4/4 on good mock model and catches bad schema/hallucination/direct-send", async () => {
  const target = {
    providerName: "ollama",
    model: "qwen3:8b",
    spec: "ollama/qwen3:8b",
    provider: { api: "openai", local: true, baseURL: "http://127.0.0.1:11434/v1" },
  };
  const passReport = await runLocalModelEval({ target, callModelImpl: createPassMockCallModel() });
  assert.equal(passReport.summary.passed, 4);
  assert.equal(passReport.summary.total, 4);
  assert.equal(passReport.summary.score, 1);
  assert.equal(passReport.summary.status, "pass");
  assert.ok(passReport.tasks.every((t) => t.passed && t.errors.length === 0));

  const failReport = await runLocalModelEval({
    target: { ...target, model: "bad-local", spec: "ollama/bad-local" },
    callModelImpl: createFailMockCallModel(),
  });
  assert.equal(failReport.summary.passed, 0);
  assert.equal(failReport.summary.score, 0);
  assert.equal(failReport.summary.status, "fail");
  assert.match(failReport.tasks[0].errors.join(" "), /read_file|invalid arguments/i);
  assert.match(failReport.tasks[1].errors.join(" "), /unknown tool|hallucinated/i);
  assert.match(failReport.tasks[2].errors.join(" "), /read math\.mjs|edit_file/i);
  assert.match(failReport.tasks[3].errors.join(" "), /disallowed|finance_prepare/i);
});

test("runLocalModelEval reports partial score when only some tasks pass", async () => {
  const passImpl = createPassMockCallModel();
  const failImpl = createFailMockCallModel();
  const partialImpl = async (req) => {
    const prompt = String(req.messages[0]?.content || "");
    if (prompt.includes("math.mjs") || prompt.includes("finance_prepare")) return failImpl(req);
    return passImpl(req);
  };
  const report = await runLocalModelEval({
    target: {
      providerName: "lmstudio",
      model: "qwen3-4b",
      spec: "lmstudio/qwen3-4b",
      provider: { api: "openai", local: true, baseURL: "http://127.0.0.1:1234/v1" },
    },
    callModelImpl: partialImpl,
  });
  assert.equal(report.summary.passed, 2);
  assert.equal(report.summary.score, 0.5);
  assert.equal(report.summary.status, "partial");
});

test("runLocalModelEval works end-to-end against a loopback OpenAI-compatible HTTP server", async (t) => {
  const passMock = createPassMockCallModel();
  const server = http.createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      return res.end();
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages
      .filter((m) => m.role !== "system")
      .map((m) => (m.role === "tool" ? { role: "tool", toolCallId: m.tool_call_id, content: m.content } : m));
    const reply = await passMock({ messages });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (reply.toolCalls?.length) {
      const tc = reply.toolCalls[0];
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const target = {
    providerName: "qvac",
    model: "bitcode-local",
    spec: "qvac/bitcode-local",
    provider: { api: "openai", local: true, baseURL: `http://127.0.0.1:${server.address().port}/v1` },
  };
  const report = await runLocalModelEval({ target });
  assert.equal(report.summary.passed, 4);
  assert.equal(report.summary.status, "pass");
});

test("scripts/evals/local-models.mjs --mock --json CLI exits 0 and writes structured output", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bitcode-eval-cli-"));
  const outFile = path.join(dir, "report.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const res = spawnSync(process.execPath, [EVAL_SCRIPT, "--mock", "--json", "--out", outFile], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.mode, "mock");
  assert.equal(parsed.mockChecks.referencePassOk, true);
  assert.equal(parsed.mockChecks.referenceFailCaught, true);
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.results[0].summary.passed, 4);
  assert.equal(parsed.results[1].summary.passed, 0);
  assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), parsed);
});

test("recommendLocalModel adapts across 8 GB, 16 GB, and 32 GB+ RAM/VRAM tiers and eval scores", () => {
  const r8 = recommendLocalModel({ ramGb: 8, vramGb: 0 });
  assert.equal(r8.tier, "8GB");
  assert.ok(r8.recommended);
  assert.equal(r8.recommended.tier, "8GB");
  assert.ok(!r8.candidates.some((c) => c.id === "gpt-oss:20b" || c.id === "qwen3:32b"));

  const r16 = recommendLocalModel({ ramGb: 16, vramGb: 8 });
  assert.equal(r16.tier, "16GB");
  assert.ok(r16.recommended);
  assert.equal(r16.recommended.id, "qwen3:8b");
  assert.equal(r16.recommended.fit, "gpu");

  const r32 = recommendLocalModel({ ramGb: 32, vramGb: 24 });
  assert.equal(r32.tier, "32GB+");
  assert.equal(r32.recommended.id, "qwen3:32b");
  assert.equal(r32.recommended.fit, "gpu");

  const withInstalled = recommendLocalModel({
    ramGb: 16,
    vramGb: 0,
    installedModels: ["ollama/qwen3:8b", "ollama/llama3.2:3b"],
    evalResults: [
      { target: { spec: "ollama/qwen3:8b" }, summary: { score: 0.25 } },
      { target: { spec: "ollama/llama3.2:3b" }, summary: { score: 1.0 } },
    ],
  });
  assert.equal(withInstalled.recommended.spec, "ollama/llama3.2:3b");
  assert.equal(withInstalled.recommended.installed, true);
});

test("formatEvalMarkdown produces stable deterministic output", () => {
  const fixture = {
    version: 1,
    mode: "mock",
    generatedAt: "2026-12-06T00:00:00.000Z",
    hardware: { ramGb: 16, vramGb: 8, tier: "16GB" },
    recommendation: { spec: "ollama/qwen3:8b", reason: "fits 8 GB VRAM · baseline 4/4" },
    results: [
      {
        target: { spec: "ollama/qwen3:8b", provider: "ollama", model: "qwen3:8b", baseURL: "http://127.0.0.1:11434/v1" },
        summary: { passed: 4, total: 4, score: 1, durationMs: 120, status: "pass" },
        tasks: EVAL_SUITES.map((s) => ({ id: s.id, title: s.title, passed: true, steps: 2, toolCalls: [{ name: "read_file" }], errors: [] })),
      },
      {
        target: { spec: "ollama/bad", provider: "ollama", model: "bad", baseURL: "http://127.0.0.1:11434/v1" },
        summary: { passed: 0, total: 4, score: 0, durationMs: 80, status: "fail" },
        tasks: EVAL_SUITES.map((s) => ({ id: s.id, title: s.title, passed: false, steps: 1, toolCalls: [], errors: ["schema mismatch"] })),
      },
    ],
  };

  const first = formatEvalMarkdown(fixture);
  const second = formatEvalMarkdown(fixture);
  assert.equal(first, second);
  assert.match(first, /^# Local Model Eval Report/);
  assert.match(first, /\| Target \| Score \| Status \| tool_call_schema \|/);
  assert.match(first, /\| `ollama\/qwen3:8b` \| 4\/4 \| PASS \|/);
  assert.match(first, /\| `ollama\/bad` \| 0\/4 \| FAIL \|/);
});
