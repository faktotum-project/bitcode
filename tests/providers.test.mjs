import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { callModel, providerHealth } from "../src/providers.mjs";
import { runAgent } from "../src/agent.mjs";
import { createWorkMeter } from "../src/work-meter.mjs";

let server;
let port;
let handler;

before(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
});
after(() => server.close());

const provider = () => ({ api: "openai", baseURL: `http://127.0.0.1:${port}/v1` });
const call = () =>
  callModel({ provider: provider(), model: "m", apiKey: null, system: "s", messages: [{ role: "user", content: "x" }], tools: [] });

test("callModel retries on 429 (Retry-After) and recovers", async () => {
  let hits = 0;
  handler = (req, res) => {
    hits++;
    if (hits <= 2) {
      res.writeHead(429, { "retry-after": "0" });
      return res.end("rate limited");
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "ok" } }] }) + "\n\n");
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const r = await call();
  assert.equal(r.text, "ok");
  assert.equal(hits, 3);
});

test("callModel does not retry a non-retryable 400", async () => {
  let hits = 0;
  handler = (req, res) => {
    hits++;
    res.writeHead(400);
    res.end("bad request");
  };
  await assert.rejects(call(), /HTTP 400/);
  assert.equal(hits, 1);
});

test("providerHealth reports reachable vs dead endpoints", async () => {
  handler = (req, res) => {
    res.writeHead(200);
    res.end("{}");
  };
  const ok = await providerHealth(provider(), null);
  assert.equal(ok.ok, true);
  const dead = await providerHealth({ api: "openai", baseURL: "http://127.0.0.1:1/v1" }, null);
  assert.equal(dead.ok, false);
});

function stream(res, events, done = false) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}

test("Responses replays reasoning and function calls, emits text and usage", async () => {
  const requests = [];
  const reasoning = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "opaque" };
  const fn = { id: "fc_1", type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}', status: "completed" };
  handler = (req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      requests.push(JSON.parse(body));
      assert.equal(req.url, "/v1/responses");
      stream(res, requests.length === 1 ? [{ type: "response.completed", response: { status: "completed", output: [reasoning, fn], usage: { input_tokens: 10, output_tokens: 5 } } }] : [
        { type: "response.output_text.delta", delta: "done" },
        { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 20, output_tokens: 4 } } },
      ]);
    });
  };
  const p = { ...provider(), api: "responses", reasoningEffort: "medium", maxOutputTokens: 5000 };
  const first = await callModel({ provider: p, model: "gpt-6-astra", system: "system", messages: [{ role: "user", content: "read" }], tools: [{ name: "read_file", parameters: { type: "object" } }] });
  assert.equal(first.toolCalls[0].args.path, "a.txt"); assert.equal(first.usage.output_tokens, 5);
  let text = "";
  const second = await callModel({ provider: p, model: "gpt-6-astra", system: "system", messages: [{ role: "user", content: "read" }, { role: "assistant", content: "", toolCalls: first.toolCalls, providerState: first.providerState }, { role: "tool", toolCallId: "call_1", content: "file text" }], tools: [], onDelta: s => text += s });
  assert.equal(text, "done"); assert.equal(second.text, "done");
  assert.deepEqual(requests[1].input.slice(1, 3), [reasoning, fn]);
  assert.equal(requests[1].input[3].type, "function_call_output");
  assert.equal(requests[0].store, false); assert.equal(requests[0].reasoning.effort, "medium");
});

test("malformed tool JSON, truncated streams and provider error events fail closed", async () => {
  const scenarios = [
    [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "write", arguments: '{"broken"' } }] } }] }],
    [{ error: { message: "stream error" } }],
  ];
  for (const events of scenarios) { handler = (_req, res) => stream(res, events, true); await assert.rejects(call()); }
  handler = (_req, res) => stream(res, [{ choices: [{ delta: { content: "partial" } }] }]);
  await assert.rejects(call(), /before completion/);
});

test("Responses incomplete response is not treated as success", async () => {
  handler = (_req, res) => stream(res, [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }]);
  await assert.rejects(callModel({ provider: { ...provider(), api: "responses" }, model: "m", system: "s", messages: [], tools: [] }), /max_output_tokens/);
});

test('Chat length preserves final delta and usage, drops truncated tools, forwards output controls', async () => {
  let request, hits = 0;
  handler = (req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      request = JSON.parse(body); hits++;
      stream(res, [
        { choices: [{ delta: { content: 'partial ', tool_calls: [{ index: 0, id: 'a', function: { name: 'write_file', arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { content: 'final token' }, finish_reason: 'length' }] },
        { choices: [], usage: { prompt_tokens: 3900, completion_tokens: 196 } },
      ], true);
    });
  };
  let visible = '';
  const result = await callModel({ provider: { ...provider(), discovery: 'ollama', maxOutputTokens: 2048, reasoningEffort: 'none' }, model: 'gemma4:26b', messages: [], onDelta: s => visible += s });
  assert.equal(request.max_tokens, 2048); assert.equal(request.reasoning_effort, 'none');
  assert.equal(result.text, 'partial final token'); assert.equal(visible, result.text);
  assert.equal(result.incomplete, 'length'); assert.deepEqual(result.toolCalls, []);
  assert.equal(result.usage.output_tokens, 196); assert.match(result.completionHint, /num_ctx/); assert.equal(hits, 1);
});

test('Chat rejects invalid output limits before contacting a provider', async () => {
  for (const maxOutputTokens of [0, -1, '4096', 1.5]) await assert.rejects(callModel({ provider: { ...provider(), maxOutputTokens }, model: 'm', messages: [] }), /positive integer/);
});

test("Anthropic streaming preserves initial tool input and detects error events", async () => {
  handler = (_req, res) => stream(res, [
    { type: "message_start", message: { usage: { input_tokens: 12 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "read", input: { path: "a" } } },
    { type: "message_delta", usage: { output_tokens: 4 } }, { type: "message_stop" },
  ]);
  const args = { provider: { api: "anthropic", baseURL: `http://127.0.0.1:${port}` }, model: "m", apiKey: "test", system: "s", messages: [], tools: [] };
  const result = await callModel(args);
  assert.equal(result.toolCalls[0].args.path, "a"); assert.equal(result.usage.input_tokens, 12);
  handler = (_req, res) => stream(res, [{ type: "error", error: { message: "overloaded" } }]);
  await assert.rejects(callModel(args), /overloaded/);
});

test("provider request cancellation closes the HTTP stream promptly", async () => {
  handler = (req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": keepalive\n\n"); req.on("close", () => res.end()); };
  const controller = new AbortController();
  const promise = callModel({ provider: provider(), model: "m", messages: [], tools: [], signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(promise);
});

test("401 is unhealthy, even when the endpoint is reachable", async () => {
  handler = (_req, res) => { res.writeHead(401); res.end(); };
  assert.equal((await providerHealth(provider(), "bad")).ok, false);
});

test("Chat reasoning deltas reach onReasoning and stay out of the answer text", async () => {
  handler = (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of [{ reasoning: "think " }, { reasoning_content: "more" }, { content: "answer" }]) res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  };
  let thought = "", visible = "";
  const r = await callModel({ provider: provider(), model: "m", system: "s", messages: [{ role: "user", content: "x" }], tools: [], onDelta: s => visible += s, onReasoning: s => thought += s });
  assert.equal(r.text, "answer"); assert.equal(visible, "answer"); assert.equal(thought, "think more");
});

test("Kimi streams usage, preserves reasoning for tools and never replays it across services", async () => {
  const requests = [];
  handler = (req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      requests.push(JSON.parse(body));
      if (requests.length === 1) return stream(res, [
        { choices: [{ delta: { reasoning_content: "think " } }] },
        { choices: [{ delta: { reasoning_content: "carefully", tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ], true);
      stream(res, [
        { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } },
      ], true);
    });
  };
  const p = { ...provider(), preserveReasoning: true, useMaxCompletionTokens: true, includeUsage: true, maxOutputTokens: 8192, reasoningEffort: "high" };
  const tools = [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }];
  const first = await callModel({ provider: p, model: "kimi-k3.1-pro", system: "s", messages: [{ role: "user", content: "read" }], tools });
  assert.equal(first.toolCalls[0].args.path, "a.txt");
  assert.equal(first.providerState.reasoningContent, "think carefully");
  assert.equal(first.usage.output_tokens, 5);
  assert.equal(requests[0].max_completion_tokens, 8192);
  assert.equal(requests[0].max_tokens, undefined);
  assert.equal(requests[0].reasoning_effort, "high");
  assert.deepEqual(requests[0].stream_options, { include_usage: true });

  const messages = [
    { role: "user", content: "read" },
    { role: "assistant", content: "", toolCalls: first.toolCalls, providerState: first.providerState },
    { role: "tool", toolCallId: "call_1", name: "read_file", content: "file text" },
  ];
  const second = await callModel({ provider: p, model: "kimi-k3.1-pro", system: "s", messages, tools: [] });
  assert.equal(second.text, "done");
  assert.equal(second.usage.input_tokens, 20);
  const assistant = requests[1].messages.find(m => m.role === "assistant");
  assert.equal(assistant.reasoning_content, "think carefully");
  assert.equal(assistant.tool_calls[0].id, "call_1");

  const crossServiceState = { ...first.providerState, baseURL: "https://api.kimi.ai/coding/v1" };
  await callModel({ provider: p, model: "kimi-k3.1-pro", system: "s", messages: [{ role: "assistant", content: "", providerState: crossServiceState }], tools: [] });
  assert.equal(requests[2].messages.find(m => m.role === "assistant").reasoning_content, undefined);
});

test("Kimi non-streaming responses retain reasoning without streaming options", async () => {
  let request;
  handler = (req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      request = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok", reasoning_content: "thought" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    });
  };
  const p = { ...provider(), preserveReasoning: true, includeUsage: true, stream: false };
  const result = await callModel({ provider: p, model: "k3.1-pro", messages: [{ role: "user", content: "x" }], tools: [] });
  assert.equal(request.stream, false);
  assert.equal(request.stream_options, undefined);
  assert.equal(result.text, "ok");
  assert.equal(result.providerState.reasoningContent, "thought");
  assert.equal(result.usage.output_tokens, 2);
});

test("Anthropic payload sets cache_control on system, last tool, and conversation prefix, and normalizes cache usage", async () => {
  const requests = [];
  handler = (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      stream(res, [
        { type: "message_start", message: { usage: { input_tokens: 42, cache_creation_input_tokens: 1200, cache_read_input_tokens: 3400 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cached ok" } },
        { type: "message_delta", usage: { output_tokens: 88 } },
        { type: "message_stop" },
      ]);
    });
  };
  const p = { api: "anthropic", baseURL: `http://127.0.0.1:${port}` };
  const tools = [
    { name: "read_file", description: "read", parameters: { type: "object" } },
    { name: "grep", description: "search", parameters: { type: "object" } },
  ];
  const messages = [
    { role: "user", content: "first prompt" },
    { role: "assistant", content: "", toolCalls: [{ id: "tc_1", name: "read_file", args: { path: "a.js" } }] },
    { role: "tool", toolCallId: "tc_1", name: "read_file", content: "file body" },
    { role: "user", content: "follow up" },
  ];
  const result = await callModel({ provider: p, model: "claude-sonnet-4-6", apiKey: "test-key", system: "system prompt", messages, tools });

  assert.equal(result.text, "cached ok");
  assert.deepEqual(result.usage, { input_tokens: 42, output_tokens: 88, cache_read_tokens: 3400, cache_write_tokens: 1200 });

  const req = requests[0];
  assert.deepEqual(req.system, [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }]);
  assert.equal(req.tools[0].cache_control, undefined);
  assert.deepEqual(req.tools[1].cache_control, { type: "ephemeral" });
  // Merged messages: [0: user("first prompt"), 1: assistant(tool_use), 2: user(tool_result + "follow up")]
  assert.equal(req.messages.length, 3);
  assert.deepEqual(req.messages[0].content.at(-1).cache_control, { type: "ephemeral" });
  assert.equal(req.messages[1].content.at(-1).cache_control, undefined);
  assert.deepEqual(req.messages[2].content.at(-1).cache_control, { type: "ephemeral" });
});

test("OpenAI Chat and Responses APIs normalize cached_tokens into usage.cache_read_tokens", async () => {
  handler = (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/v1/responses") {
        return stream(res, [
          { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "resp ok" }] }], usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 750 } } } },
        ]);
      }
      const parsed = JSON.parse(body);
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "sync ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 800, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 600 } } }));
      }
      stream(res, [
        { choices: [{ delta: { content: "stream ok" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 640 } } },
      ], true);
    });
  };
  const chatStream = await callModel({ provider: provider(), model: "m", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.deepEqual(chatStream.usage, { input_tokens: 900, output_tokens: 40, cache_read_tokens: 640 });

  const chatSync = await callModel({ provider: { ...provider(), stream: false }, model: "m", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.deepEqual(chatSync.usage, { input_tokens: 800, output_tokens: 30, cache_read_tokens: 600 });

  const resp = await callModel({ provider: { ...provider(), api: "responses" }, model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.deepEqual(resp.usage, { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 750 });
});

test("6-turn reference session replay measures uncached vs cached input token cost", async (t) => {
  const stripCC = (v) => {
    if (Array.isArray(v)) return v.map(stripCC);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) if (k !== "cache_control") out[k] = stripCC(val);
      return out;
    }
    return v;
  };
  const tok = (v) => Math.ceil(JSON.stringify(v).length / 4);
  const cacheStore = new Set();
  const replay = { calls: 0, uncachedTotalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  const turnOutputs = [
    { tool: { id: "t1", name: "read_file", args: { path: "src/agent.mjs" } }, reply: "Inspected src/agent.mjs and verified loop invariants. ".repeat(6) },
    { reply: "Reviewed concurrency barriers and confirmed Promise.all read flush order. ".repeat(6) },
    { tool: { id: "t3", name: "grep", args: { pattern: "cache_control" } }, reply: "Located Anthropic provider formatting and usage normalization points. ".repeat(6) },
    { reply: "Updated context compaction cut logic to preserve tool pairs cleanly. ".repeat(6) },
    { tool: { id: "t5", name: "read_file", args: { path: "src/work-meter.mjs" } }, reply: "Checked work-meter snapshot and datum formatting for cached tokens. ".repeat(6) },
    { reply: "All verification checks and replay measurements are complete. ".repeat(6) },
  ];
  let turnIdx = 0;
  let awaitingToolResult = false;

  handler = (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const segments = [];
      if (parsed.tools?.length) {
        segments.push({ key: { tools: stripCC(parsed.tools) }, tokens: tok(stripCC(parsed.tools)), hasCC: Boolean(parsed.tools.at(-1)?.cache_control) });
      }
      if (parsed.system) {
        segments.push({
          key: { system: stripCC(parsed.system) },
          tokens: tok(stripCC(parsed.system)),
          hasCC: Array.isArray(parsed.system) && Boolean(parsed.system.at(-1)?.cache_control),
        });
      }
      for (const m of parsed.messages || []) {
        for (const b of m.content || []) {
          segments.push({ key: { role: m.role, block: stripCC(b) }, tokens: tok(stripCC(b)), hasCC: Boolean(b.cache_control) });
        }
      }

      const accKeys = [];
      let totalTokens = 0, cachedHitTokens = 0, lastCheckpointTokens = 0;
      const newKeys = [];
      for (const seg of segments) {
        accKeys.push(seg.key);
        totalTokens += seg.tokens;
        if (seg.hasCC) {
          const prefixKey = JSON.stringify(accKeys);
          lastCheckpointTokens = totalTokens;
          if (cacheStore.has(prefixKey)) cachedHitTokens = totalTokens;
          else newKeys.push(prefixKey);
        }
      }
      for (const k of newKeys) cacheStore.add(k);

      const cacheRead = cachedHitTokens;
      const cacheCreate = Math.max(0, lastCheckpointTokens - cachedHitTokens);
      const uncachedTail = Math.max(0, totalTokens - lastCheckpointTokens);

      const spec = turnOutputs[turnIdx];
      let replyText = spec.reply;
      let toolUse = null;
      if (spec.tool && !awaitingToolResult) {
        toolUse = spec.tool;
        awaitingToolResult = true;
      } else {
        awaitingToolResult = false;
        turnIdx++;
      }
      const outTokens = tok(toolUse || replyText);

      replay.calls++;
      replay.uncachedTotalTokens += totalTokens;
      replay.inputTokens += uncachedTail;
      replay.outputTokens += outTokens;
      replay.cacheReadTokens += cacheRead;
      replay.cacheWriteTokens += cacheCreate;

      const events = [
        { type: "message_start", message: { usage: { input_tokens: uncachedTail, cache_creation_input_tokens: cacheCreate, cache_read_input_tokens: cacheRead } } },
      ];
      if (toolUse) {
        events.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolUse.id, name: toolUse.name, input: toolUse.args } });
      } else {
        events.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        events.push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: replyText } });
      }
      events.push({ type: "message_delta", usage: { output_tokens: outTokens } });
      events.push({ type: "message_stop" });
      stream(res, events);
    });
  };

  const system = ("You are bitcode, a careful coding agent. Follow repository instructions and verify every change.\n".repeat(48)).trim();
  const tools = [
    { name: "read_file", description: "Read file contents from workspace", parameters: { type: "object", properties: { path: { type: "string" } } }, effect: "read", run: ({ path: p }) => `// contents of ${p}\n` + "export const x = 1;\n".repeat(60) },
    { name: "grep", description: "Search patterns across files", parameters: { type: "object", properties: { pattern: { type: "string" } } }, effect: "read", run: ({ pattern }) => `match: ${pattern}\n`.repeat(45) },
    { name: "glob", description: "Find files by glob pattern", parameters: { type: "object", properties: { pattern: { type: "string" } } }, effect: "read", run: () => "src/agent.mjs" },
    { name: "list_dir", description: "List directory contents", parameters: { type: "object", properties: { path: { type: "string" } } }, effect: "read", run: () => "src/" },
    { name: "edit_file", description: "Apply exact edits to a file", parameters: { type: "object", properties: { path: { type: "string" } } }, effect: "local-write", run: () => "ok" },
    { name: "bash", description: "Execute a shell command", parameters: { type: "object", properties: { command: { type: "string" } } }, effect: "local-write", run: () => "ok" },
  ];
  const anthropicTarget = { provider: { api: "anthropic", baseURL: `http://127.0.0.1:${port}` }, model: "claude-sonnet-4-6", apiKey: "test-key" };
  const meter = createWorkMeter({ now: () => 10_000 });
  const messages = [];
  const prompts = [
    "Inspect src/agent.mjs and check the loop structure. " + "detail ".repeat(20),
    "Confirm how concurrent read tools interact with barriers. " + "detail ".repeat(20),
    "Find where cache_control is configured in providers. " + "detail ".repeat(20),
    "Verify compaction preserves tool call/result pairs. " + "detail ".repeat(20),
    "Inspect src/work-meter.mjs for cached token accounting. " + "detail ".repeat(20),
    "Summarize the final verification results cleanly. " + "detail ".repeat(20),
  ];

  for (const prompt of prompts) {
    messages.push({ role: "user", content: prompt });
    await runAgent({
      target: anthropicTarget,
      system,
      messages,
      tools,
      hooks: { approve: () => true, onUsage: (u) => meter.onUsage(u) },
    });
  }

  const snap = meter.snapshot();
  assert.equal(snap.inTokens, replay.inputTokens);
  assert.equal(snap.outTokens, replay.outputTokens);
  assert.equal(snap.cacheReadTokens, replay.cacheReadTokens);
  assert.equal(snap.cacheWriteTokens, replay.cacheWriteTokens);

  const uncachedCostEquiv = replay.uncachedTotalTokens;
  const cachedCostEquiv = Math.round(replay.inputTokens + 1.25 * replay.cacheWriteTokens + 0.1 * replay.cacheReadTokens);
  const cacheHitPct = Number(((replay.cacheReadTokens / replay.uncachedTotalTokens) * 100).toFixed(1));
  const savingsPct = Number((((uncachedCostEquiv - cachedCostEquiv) / uncachedCostEquiv) * 100).toFixed(1));

  assert.equal(replay.calls, 9);
  assert.ok(replay.cacheReadTokens > replay.uncachedTotalTokens * 0.6, `expected >60% cache hit rate, got ${cacheHitPct}%`);
  assert.ok(cachedCostEquiv < uncachedCostEquiv * 0.5, `expected >50% cost reduction, got ${savingsPct}%`);
  t.diagnostic(
    `6-turn replay (9 model calls): uncached=${replay.uncachedTotalTokens} tok | ` +
    `with caching: uncached_tail=${replay.inputTokens}, cache_write=${replay.cacheWriteTokens}, cache_read=${replay.cacheReadTokens} ` +
    `(${cacheHitPct}% cache hit) | effective_cost_tokens=${cachedCostEquiv} vs ${uncachedCostEquiv} (${savingsPct}% savings)`,
  );
});

test("multimodal user image content blocks serialize for Anthropic, OpenAI Chat and Responses", async () => {
  const { buildUserContent } = await import("../src/mentions.mjs");
  const content = buildUserContent("inspect this chart", [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }]);
  let seenAnthropic = null;
  handler = (req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      seenAnthropic = JSON.parse(body);
      stream(res, [
        { type: "message_start", message: { usage: { input_tokens: 10 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]);
    });
  };
  await callModel({ provider: { api: "anthropic", baseURL: `http://127.0.0.1:${port}` }, model: "claude-sonnet-4-6", apiKey: "k", messages: [{ role: "user", content }], tools: [] });
  assert.equal(seenAnthropic.messages[0].content[1].type, "image");
  assert.equal(seenAnthropic.messages[0].content[1].source.media_type, "image/png");
  assert.equal(seenAnthropic.messages[0].content[1].source.data, "iVBORw0KGgo=");

  let seenChat = null;
  handler = (req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      seenChat = JSON.parse(body);
      stream(res, [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    });
  };
  await callModel({ provider: { api: "openai", baseURL: `http://127.0.0.1:${port}` }, model: "gpt-4o", apiKey: "k", messages: [{ role: "user", content }], tools: [] });
  assert.equal(seenChat.messages[0].content[1].type, "image_url");
  assert.equal(seenChat.messages[0].content[1].image_url.url, "data:image/png;base64,iVBORw0KGgo=");

  let seenResp = null;
  handler = (req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      seenResp = JSON.parse(body);
      stream(res, [{ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 10, output_tokens: 2 } } }]);
    });
  };
  await callModel({ provider: { api: "responses", baseURL: `http://127.0.0.1:${port}` }, model: "gpt-4.1", apiKey: "k", messages: [{ role: "user", content }], tools: [] });
  assert.equal(seenResp.input[0].content[0].type, "input_text");
  assert.equal(seenResp.input[0].content[1].type, "input_image");
  assert.equal(seenResp.input[0].content[1].image_url, "data:image/png;base64,iVBORw0KGgo=");
});
