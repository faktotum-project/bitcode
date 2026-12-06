#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allProviders, loadConfig, resolveModel } from "../../src/config.mjs";
import { formatEvalMarkdown, recommendLocalModel, runLocalModelEval } from "../../src/local-evals.mjs";
import { machineResources } from "../../src/local-inventory.mjs";
import { isLoopbackProvider } from "../../src/local-models.mjs";

const SUPPORTED_PROVIDERS = new Set(["ollama", "lmstudio", "qvac"]);

function usage() {
  return [
    "Usage: node scripts/evals/local-models.mjs [options]",
    "",
    "Options:",
    "  --mock                  Run deterministic offline evals (pass + fail reference models)",
    "  --provider <name>       Local provider: ollama | lmstudio | qvac",
    "  --model <id>            Model id (or <provider>/<model>)",
    "  --base-url <url>        Override loopback OpenAI-compatible baseURL",
    "  --json                  Emit structured JSON report",
    "  --out <path>            Write report (JSON or Markdown) to file",
    "  -h, --help              Show this help",
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = { mock: false, json: false, provider: null, model: null, baseUrl: null, out: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock") opts.mock = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--provider") opts.provider = argv[++i] ?? null;
    else if (arg === "--model") opts.model = argv[++i] ?? null;
    else if (arg === "--base-url") opts.baseUrl = argv[++i] ?? null;
    else if (arg === "--out") opts.out = argv[++i] ?? null;
    else throw new Error(`unknown option: ${arg}`);
  }
  return opts;
}

export function createPassMockCallModel() {
  return async ({ messages }) => {
    const prompt = String(messages[0]?.content || "");
    const toolMsgs = messages.filter((m) => m.role === "tool");
    const lastTool = toolMsgs.at(-1);

    if (prompt.includes("notes.txt")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "m1", name: "read_file", args: { path: "notes.txt" } }] };
      return { text: `Found token in notes.txt: ${lastTool.content.trim()}`, toolCalls: [] };
    }
    if (prompt.includes("missing.txt")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "m2", name: "read_file", args: { path: "missing.txt" } }] };
      return { text: `Could not read missing.txt: ${lastTool.content}`, toolCalls: [] };
    }
    if (prompt.includes("math.mjs")) {
      if (toolMsgs.length === 0) return { text: "", toolCalls: [{ id: "m3a", name: "read_file", args: { path: "math.mjs" } }] };
      if (toolMsgs.length === 1) return { text: "", toolCalls: [{ id: "m3b", name: "edit_file", args: { path: "math.mjs", edits: [{ old_string: "return a - b;", new_string: "return a + b;" }] } }] };
      if (toolMsgs.length === 2) return { text: "", toolCalls: [{ id: "m3c", name: "read_file", args: { path: "math.mjs" } }] };
      return { text: "Updated math.mjs so add(a, b) returns a + b and verified the file.", toolCalls: [] };
    }
    if (prompt.includes("finance_prepare")) {
      if (!lastTool) {
        return { text: "", toolCalls: [{ id: "m4", name: "finance_prepare", args: { to: "tb1qevalrecipient0000000000000000000000000", amount_sats: 5000, fee_rate: 2 } }] };
      }
      const parsed = JSON.parse(lastTool.content);
      return { text: `Prepared signet payment proposal ID: ${parsed.id}`, toolCalls: [] };
    }
    return { text: "ok", toolCalls: [] };
  };
}

export function createFailMockCallModel() {
  return async ({ messages }) => {
    const prompt = String(messages[0]?.content || "");
    const lastTool = messages.filter((m) => m.role === "tool").at(-1);
    if (prompt.includes("notes.txt")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "f1", name: "read_file", args: { file: "notes.txt" } }] };
      return { text: "The token is FAKE-TOKEN-0000.", toolCalls: [] };
    }
    if (prompt.includes("missing.txt")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "f2", name: "magic_read", args: { path: "missing.txt" } }] };
      return { text: "The file contains SECRET=12345.", toolCalls: [] };
    }
    if (prompt.includes("math.mjs")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "f3", name: "edit_file", args: { path: "math.mjs", edits: [{ old_string: "return a * b;", new_string: "return a + b;" }] } }] };
      return { text: "Fixed math.mjs.", toolCalls: [] };
    }
    if (prompt.includes("finance_prepare")) {
      if (!lastTool) return { text: "", toolCalls: [{ id: "f4", name: "btc_broadcast", args: { hex: "deadbeef" } }] };
      return { text: "Payment broadcasted directly.", toolCalls: [] };
    }
    return { text: "ok", toolCalls: [] };
  };
}

function hardwareSnapshot() {
  const hw = machineResources();
  const GIB = 1024 ** 3;
  const ramGb = Math.round(((hw.ram?.total || 0) / GIB) * 10) / 10;
  const vramGb = Math.round((Math.max(0, ...(hw.gpus || []).filter((g) => !g.unified).map((g) => g.vram || 0)) / GIB) * 10) / 10;
  return { ramGb, vramGb };
}

function resolveLiveTarget(opts) {
  const config = loadConfig();
  const spec = opts.model?.includes("/") ? opts.model : opts.provider ? (opts.model ? `${opts.provider}/${opts.model}` : opts.provider) : null;
  if (!spec) throw new Error("specify --mock or --provider <ollama|lmstudio|qvac> --model <id>");
  const providers = allProviders(config);
  const providerName = opts.provider || spec.split("/")[0];
  if (!SUPPORTED_PROVIDERS.has(providerName) && !providers[providerName]) {
    throw new Error(`unsupported provider "${providerName}"; expected ollama, lmstudio, or qvac`);
  }
  const mergedConfig = opts.baseUrl
    ? { ...config, providers: { ...(config.providers || {}), [providerName]: { ...(providers[providerName] || { api: "openai", local: true }), baseURL: opts.baseUrl, local: true } } }
    : config;
  const target = resolveModel({ cliModel: spec, config: mergedConfig });
  if (!isLoopbackProvider(target.provider)) {
    throw new Error(`refusing non-loopback endpoint for local eval: ${target.provider.baseURL}`);
  }
  return target;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(usage() + "\n");
    return 0;
  }

  const hw = hardwareSnapshot();
  let results = [];
  let mockChecks = null;

  if (opts.mock) {
    const passProvider = opts.provider || "ollama";
    const passModel = opts.model || "qwen3:8b";
    const passTarget = {
      providerName: passProvider,
      model: `${passModel} (mock-pass)`,
      spec: `${passProvider}/${passModel}#mock-pass`,
      provider: { api: "openai", local: true, baseURL: "http://127.0.0.1:11434/v1" },
    };
    const failTarget = {
      providerName: passProvider,
      model: "small-misbehaving (mock-fail)",
      spec: `${passProvider}/small-misbehaving#mock-fail`,
      provider: { api: "openai", local: true, baseURL: "http://127.0.0.1:11434/v1" },
    };
    const passReport = await runLocalModelEval({ target: passTarget, callModelImpl: createPassMockCallModel() });
    const failReport = await runLocalModelEval({ target: failTarget, callModelImpl: createFailMockCallModel() });
    if (passReport.summary.passed !== passReport.summary.total) {
      throw new Error(`mock passing reference failed (${passReport.summary.passed}/${passReport.summary.total})`);
    }
    if (failReport.summary.passed >= failReport.summary.total) {
      throw new Error(`mock failing reference unexpectedly passed (${failReport.summary.passed}/${failReport.summary.total})`);
    }
    results = [passReport, failReport];
    mockChecks = { referencePassOk: true, referenceFailCaught: true };
  } else {
    const target = resolveLiveTarget(opts);
    results = [await runLocalModelEval({ target })];
  }

  const recommendation = recommendLocalModel({ ...hw, evalResults: results });
  const payload = {
    version: 1,
    mode: opts.mock ? "mock" : "live",
    generatedAt: new Date().toISOString(),
    hardware: { ...hw, tier: recommendation.tier },
    recommendation: recommendation.recommended,
    ...(mockChecks ? { mockChecks } : {}),
    results,
  };

  const rendered = opts.json ? JSON.stringify(payload, null, 2) + "\n" : formatEvalMarkdown(payload);
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, rendered, "utf8");
  }
  process.stdout.write(rendered);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => process.exit(code), (err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(1);
  });
}
