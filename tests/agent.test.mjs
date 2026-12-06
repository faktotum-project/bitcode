import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runAgent, agentLimits } from "../src/agent.mjs";
import { compactContext, estimateContextTokens } from "../src/context.mjs";
import { createEventBus, createRunContext } from "../src/runtime/events.mjs";
import { bitcoinTools, assertReadOnlyRpc } from '../src/bitcoin/tools.mjs';

// A mock OpenAI-compatible SSE endpoint; each test sets `script(res)` to decide
// the per-request response (tool calls first, then a final text).
let server;
let port;
let script;

before(async () => {
  server = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => script(res));
  });
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
});
after(() => server.close());

function sse(res, chunks) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write("data: " + JSON.stringify(c) + "\n\n");
  res.write("data: [DONE]\n\n");
  res.end();
}
const target = () => ({ provider: { api: "openai", baseURL: `http://127.0.0.1:${port}/v1` }, model: "m", apiKey: null });
const toolCall = (i, id, name) => ({ choices: [{ delta: { tool_calls: [{ index: i, id, function: { name, arguments: "{}" } }] } }] });
const textChunk = (s) => ({ choices: [{ delta: { content: s } }] });

test('address inspection rejects a mainnet address on signet before network IO', async () => {
  const tool = bitcoinTools({ bitcoin: { network: 'signet', esploraUrl: 'http://127.0.0.1:1' } }).find(t => t.name === 'btc_address');
  await assert.rejects(tool.run({ address: '162bzZT2hJfv5Gm3ZmWfWfHJjCtMD6rHhw' }), /different Bitcoin network.*signet/);
  await assert.rejects(tool.run({ address: 'not-an-address' }), /no request was sent/);
});

test('truncated model turn is checkpointed as incomplete without executing tools or retrying', async () => {
  let writes = 0, calls = 0, checkpoints = 0;
  const messages = [{ role: 'user', content: 'investigate' }];
  const result = await runAgent({ target: target(), messages, tools: [{ name: 'write_file', run: () => writes++ }],
    hooks: { onCheckpoint: () => checkpoints++ },
    callModelImpl: async () => { calls++; return { text: 'partial report', incomplete: 'length', toolCalls: [{ id: 'a', name: 'write_file', args: {} }] }; } });
  assert.match(result, /^\[stopped:/); assert.match(result, /partial report/);
  assert.equal(writes, 0); assert.equal(calls, 1); assert.equal(checkpoints, 1);
  assert.equal(messages[1].incomplete, 'length'); assert.deepEqual(messages[1].toolCalls, []);
});

test("independent tool calls in one turn run concurrently", async () => {
  let turn = 0;
  script = (res) =>
    ++turn === 1
      ? sse(res, [toolCall(0, "c1", "slow"), toolCall(1, "c2", "slow")])
      : sse(res, [textChunk("done")]);
  let active = 0;
  let maxActive = 0;
  const slow = {
    name: "slow",
    mutating: false,
    parameters: {},
    run: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return "ok";
    },
  };
  const out = await runAgent({ target: target(), messages: [{ role: "user", content: "go" }], system: "s", tools: [slow], limits: agentLimits({}) });
  assert.equal(out, "done");
  assert.equal(maxActive, 2); // both ran at the same time
});

test("per-turn tool budget refuses excess calls but still answers each tool_use", async () => {
  let turn = 0;
  script = (res) =>
    ++turn === 1 ? sse(res, [toolCall(0, "c1", "t"), toolCall(1, "c2", "t")]) : sse(res, [textChunk("done")]);
  let ran = 0;
  const tool = { name: "t", mutating: false, parameters: {}, run: async () => (ran++, "ok") };
  const msgs = [{ role: "user", content: "go" }];
  await runAgent({ target: target(), messages: msgs, system: "s", tools: [tool], limits: agentLimits({ agent: { maxToolCallsPerTurn: 1 } }) });
  assert.equal(ran, 1);
  const toolResults = msgs.filter((m) => m.role === "tool");
  assert.equal(toolResults.length, 2); // every tool_use got a result
  assert.ok(toolResults.some((m) => String(m.content).includes("budget")));
});

test("a throwing tool is retried with backoff, then succeeds", async () => {
  let turn = 0;
  script = (res) => (++turn === 1 ? sse(res, [toolCall(0, "c1", "flaky")]) : sse(res, [textChunk("done")]));
  let tries = 0;
  const flaky = {
    name: "flaky",
    mutating: false,
    parameters: {},
    run: async () => {
      if (++tries < 3) throw new Error("transient");
      return "recovered";
    },
  };
  const msgs = [{ role: "user", content: "go" }];
  await runAgent({ target: target(), messages: msgs, system: "s", tools: [flaky], limits: agentLimits({ agent: { toolRetryAttempts: 3, toolRetryDelay: 2 } }) });
  assert.equal(tries, 3);
  assert.equal(msgs.find((m) => m.role === "tool").content, "recovered");
});

test("fallback target answers when the primary call fails", async () => {
  script = (res) => sse(res, [textChunk("from fallback")]);
  const dead = { provider: { api: "openai", baseURL: "http://127.0.0.1:1/v1" }, model: "m", apiKey: null };
  let fellBack = false;
  const out = await runAgent({
    target: dead,
    fallbacks: [target()],
    messages: [{ role: "user", content: "x" }],
    system: "s",
    tools: [],
    hooks: { onFallback: () => (fellBack = true) },
  });
  assert.equal(out, "from fallback");
  assert.equal(fellBack, true);
});

test("mutations form barriers between concurrent reads", async () => {
  let turn = 0, value = 0;
  script = res => ++turn === 1 ? sse(res, [toolCall(0, "a", "read"), toolCall(1, "b", "write"), toolCall(2, "c", "read"), toolCall(3, "d", "write")]) : sse(res, [textChunk("done")]);
  const sequence = [];
  const tools = [
    { name: "read", mutating: false, parameters: {}, run: async () => { await new Promise(r => setTimeout(r, 10)); sequence.push(`read:${value}`); return value; } },
    { name: "write", mutating: true, parameters: {}, run: async () => { sequence.push(`write:${++value}`); return value; } },
  ];
  await runAgent({ target: target(), messages: [], tools, hooks: { approve: () => true } });
  assert.deepEqual(sequence, ["read:0", "write:1", "read:1", "write:2"]);
});

test("side effects are never automatically retried", async () => {
  let turn = 0, calls = 0;
  script = res => ++turn === 1 ? sse(res, [toolCall(0, "a", "pay")]) : sse(res, [textChunk("done")]);
  const messages = [];
  await runAgent({ target: target(), messages, tools: [{ name: "pay", mutating: true, run: () => { calls++; throw new Error("response lost after send"); } }], hooks: { approve: () => true }, limits: agentLimits({ agent: { toolRetryAttempts: 3 } }) });
  assert.equal(calls, 1); assert.match(messages[1].content, /response lost/);
});

test("invalid arguments and unknown tools never execute and have paired results", async () => {
  let turn = 0, called = false;
  script = res => ++turn === 1 ? sse(res, [toolCall(0, "a", "write"), toolCall(1, "b", "missing")]) : sse(res, [textChunk("done")]);
  const messages = [];
  await runAgent({ target: target(), messages, tools: [{ name: "write", parameters: { type: "object", required: ["path"] }, run: () => { called = true; } }] });
  assert.equal(called, false); assert.equal(messages.filter(m => m.role === "tool").length, 2);
  assert.match(messages[1].content, /invalid arguments/);
});

test("a run without an approval handler never executes state-changing tools", async () => {
  let turn = 0, writes = 0, reads = 0;
  script = res => ++turn === 1 ? sse(res, [toolCall(0, "a", "write"), toolCall(1, "b", "look")]) : sse(res, [textChunk("done")]);
  const messages = [];
  await runAgent({ target: target(), messages, tools: [
    { name: "write", run: () => { writes++; } },
    { name: "look", mutating: false, run: () => { reads++; return "seen"; } },
  ] });
  assert.equal(writes, 0); assert.equal(reads, 1);
  assert.match(messages[1].content, /no approval handler/);
  assert.equal(messages[2].content, "seen");
});

test("read-only mode excludes mutations even if a model requests them", async () => {
  let turn = 0, called = false;
  script = res => ++turn === 1 ? sse(res, [toolCall(0, "a", "write")]) : sse(res, [textChunk("done")]);
  const messages = [];
  await runAgent({ target: target(), messages, readOnly: true, tools: [{ name: "write", mutating: true, run: () => { called = true; } }] });
  assert.equal(called, false); assert.match(messages[1].content, /unavailable/);
});

test("budget stops repeated calls, persists final status and does not call model again", async () => {
  let modelCalls = 0, checkpoints = 0;
  script = res => { modelCalls++; sse(res, [toolCall(0, "a", "read")]); };
  const messages = [];
  const out = await runAgent({ target: target(), messages, tools: [{ name: "read", mutating: false, run: () => "ok" }], limits: agentLimits({ agent: { maxTotalToolCalls: 1 } }), hooks: { onCheckpoint: () => checkpoints++ } });
  assert.match(out, /stopped.*budget/); assert.equal(modelCalls, 1); assert.equal(messages.at(-1).content, out); assert.equal(checkpoints, 2);
});

test("cancellation pairs all results and prevents subsequent side effects", async () => {
  const controller = new AbortController(); let second = false;
  script = res => sse(res, [toolCall(0, "a", "first"), toolCall(1, "b", "second")]);
  const messages = [];
  await assert.rejects(runAgent({ target: target(), messages, signal: controller.signal, hooks: { approve: () => true }, tools: [
    { name: "first", mutating: true, run: () => { controller.abort(new Error("stop")); return "first complete"; } },
    { name: "second", mutating: true, run: () => { second = true; } },
  ] }), /stop/);
  assert.equal(second, false); assert.equal(messages.filter(m => m.role === "tool").length, 2); assert.match(messages[2].content, /cancelled/);
});

test("auth failures do not send the transcript to fallback providers", async () => {
  let calls = 0;
  script = res => { calls++; res.writeHead(401); res.end("no key"); };
  await assert.rejects(runAgent({ target: target(), fallbacks: [target()], messages: [], tools: [] }), /401/);
  assert.equal(calls, 1);
});

test("bitcoin_rpc forwards read-only methods and refuses wallet, send and control methods", async () => {
  const tool = bitcoinTools({ bitcoin: { network: "signet", esploraUrl: "http://127.0.0.1:1" } }).find(t => t.name === "bitcoin_rpc");
  assert.equal(tool.mutating, false);
  assert.equal(assertReadOnlyRpc("GetBlockchainInfo"), "getblockchaininfo");
  for (const method of ["sendtoaddress", "sendrawtransaction", "dumpprivkey", "walletpassphrase", "importdescriptors", "stop", "setban", "generatetoaddress", "listunspent", undefined])
    await assert.rejects(async () => tool.run({ method }), /only allows read-only methods/);
});

test("auto-compaction checkpoints full transcript first, preserves reference and tool pairs, and notifies hooks/bus", async () => {
  const messages = [
    { role: "user", content: "turn 1 " + "a".repeat(240) },
    { role: "assistant", content: "", toolCalls: [{ id: "tc0", name: "read", args: { p: 1 } }] },
    { role: "tool", toolCallId: "tc0", name: "read", content: "old result " + "b".repeat(240) },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "", toolCalls: [{ id: "tc1a", name: "read", args: { p: 2 } }, { id: "tc1b", name: "read", args: { p: 3 } }] },
    { role: "tool", toolCallId: "tc1a", name: "read", content: "recent 1a" },
    { role: "tool", toolCallId: "tc1b", name: "read", content: "recent 1b" },
    { role: "user", content: "turn 3" },
  ];
  const ref = messages;
  const tail = structuredClone(messages.slice(3));
  const bus = createEventBus();
  const context = createRunContext({ bus });
  const trace = [];
  const checkpoints = [];
  const compacts = [];
  const cloudFallback = { provider: { api: "anthropic", baseURL: "https://api.anthropic.com" }, model: "claude-sonnet-4-6", apiKey: "sk" };

  const out = await runAgent({
    target: { provider: { api: "openai", baseURL: "http://127.0.0.1:11434/v1" }, model: "local-m", apiKey: null },
    fallbacks: [cloudFallback],
    messages,
    system: "sys",
    tools: [],
    context,
    limits: agentLimits({ agent: { autoCompactAt: 150 } }),
    hooks: {
      onCheckpoint: (msgs) => {
        trace.push(`checkpoint:${msgs.length}`);
        checkpoints.push(structuredClone(msgs));
      },
      onCompact: (info) => {
        trace.push(`compact:${info.beforeCount}->${info.afterCount}`);
        compacts.push(info);
      },
    },
    callModelImpl: async ({ model, tools, messages: reqMsgs }) => {
      if (tools.length === 0 && reqMsgs.length === 1 && String(reqMsgs[0].content).startsWith("[")) {
        trace.push(`compactModel:${model}`);
        assert.equal(model, "local-m");
        return { text: "summarized turn 1" };
      }
      trace.push(`mainModel:${model}`);
      assert.match(reqMsgs[0].content, /^Earlier conversation summary \(reference only\):\nsummarized turn 1$/);
      return { text: "final answer" };
    },
  });

  assert.equal(out, "final answer");
  assert.strictEqual(messages, ref);
  assert.deepEqual(trace.slice(0, 4), ["checkpoint:8", "compactModel:local-m", "compact:8->6", "mainModel:local-m"]);
  assert.equal(checkpoints[0].length, 8);
  assert.equal(checkpoints[0][0].content.startsWith("turn 1 "), true);
  assert.deepEqual(messages.slice(1, 6), tail);
  assert.equal(compacts.length, 1);
  assert.ok(compacts[0].afterTokens < compacts[0].beforeTokens);
  const busCompacted = bus.replay(0).find((e) => e.type === "context.compacted");
  assert.deepEqual(busCompacted.data, compacts[0]);
});

test("auto-compaction handles contextWindow ratio, usage-driven single-turn loops, and autoCompact:false", async () => {
  const configured = agentLimits({ agent: { autoCompactAt: 8000, contextWindow: 16000, compactRatio: 0.75, keepTurns: 3, autoCompact: false, localOnly: true } });
  assert.equal(configured.autoCompactAt, 8000);
  assert.equal(configured.contextWindow, 16000);
  assert.equal(configured.compactRatio, 0.75);
  assert.equal(configured.keepTurns, 3);
  assert.equal(configured.autoCompact, false);
  assert.equal(configured.localOnly, true);

  let compactedCount = 0;
  const disabledMsgs = [{ role: "user", content: "1 " + "x".repeat(200) }, { role: "assistant", content: "a1" }, { role: "user", content: "2" }, { role: "assistant", content: "a2" }, { role: "user", content: "3" }];
  await runAgent({
    target: target(),
    messages: disabledMsgs,
    tools: [],
    limits: { contextWindow: 50, compactRatio: 0.5, autoCompact: false },
    hooks: { onCompact: () => compactedCount++ },
    callModelImpl: async () => ({ text: "ok" }),
  });
  assert.equal(compactedCount, 0);

  // Single user turn running 4 tool steps with Anthropic cached usage exceeding contextWindow * compactRatio (500 * 0.6 = 300).
  let step = 0;
  const singleTurnMsgs = [{ role: "user", content: "audit everything" }];
  const anthropicTarget = { provider: { api: "anthropic", baseURL: "http://127.0.0.1:1/v1" }, model: "claude", apiKey: "k" };
  const readTool = { name: "read", effect: "read", parameters: {}, run: () => "ok" };
  const res = await runAgent({
    target: anthropicTarget,
    messages: singleTurnMsgs,
    tools: [readTool],
    limits: { contextWindow: 500, compactRatio: 0.6, keepTurns: 2 },
    hooks: { onCompact: () => compactedCount++ },
    callModelImpl: async ({ tools }) => {
      if (tools.length === 0) return { text: "single-turn summary" };
      step++;
      if (step <= 3) {
        return {
          toolCalls: [{ id: `c${step}`, name: "read", args: { step } }],
          usage: { input_tokens: 40, output_tokens: 10, cache_read_tokens: step === 3 ? 350 : 50, cache_write_tokens: 20 },
        };
      }
      return { text: "done", usage: { input_tokens: 20, output_tokens: 5, cache_read_tokens: 100 } };
    },
  });
  assert.equal(res, "done");
  assert.equal(compactedCount, 1);
  assert.match(singleTurnMsgs[0].content, /single-turn summary/);
  // Last two tool call/result pairs (c2 and c3) stay paired and intact.
  const assistantIds = singleTurnMsgs.filter((m) => m.role === "assistant" && m.toolCalls?.length).flatMap((m) => m.toolCalls.map((tc) => tc.id));
  const toolIds = singleTurnMsgs.filter((m) => m.role === "tool").map((m) => m.toolCallId);
  assert.deepEqual(assistantIds, ["c2", "c3"]);
  assert.deepEqual(toolIds, ["c2", "c3"]);
});

test("compaction enforces local-only target constraint and rejects invalid summary outputs", async () => {
  assert.equal(estimateContextTokens([], "", []), 0);
  const cloudTarget = { provider: { api: "anthropic", baseURL: "https://api.anthropic.com" }, model: "claude", apiKey: "sk" };
  const msgs = [
    { role: "user", content: "u1 " + "x".repeat(120) }, { role: "assistant", content: "a1" },
    { role: "user", content: "u2" }, { role: "assistant", content: "a2" }, { role: "user", content: "u3" },
  ];
  await assert.rejects(
    runAgent({
      target: cloudTarget,
      messages: msgs,
      tools: [],
      limits: { autoCompactAt: 50, localOnly: true },
      callModelImpl: async () => ({ text: "should not reach" }),
    }),
    /local-only/,
  );

  // Never split a tool pair even if an anomalous user message sits inside a tool call/result span.
  const spanMsgs = [
    { role: "user", content: "u1" },
    { role: "assistant", content: "", toolCalls: [{ id: "tc1", name: "r", args: {} }] },
    { role: "user", content: "u2" },
    { role: "tool", toolCallId: "tc1", name: "r", content: "res1" },
    { role: "user", content: "u3" },
  ];
  const ok = await compactContext({ messages: spanMsgs, target: target(), keepTurns: 2, callModelImpl: async () => ({ text: "sum" }) });
  assert.equal(ok, true);
  assert.equal(spanMsgs[1].role, "assistant");
  assert.equal(spanMsgs[3].role, "tool");

  await assert.rejects(
    compactContext({ messages: [{ role: "user", content: "1" }, { role: "user", content: "2" }, { role: "user", content: "3" }], target: target(), callModelImpl: async () => ({ text: " ", toolCalls: [{ id: "x", name: "y", args: {} }] }) }),
    /did not return a text summary/,
  );
});

test("concurrent reads overlap up to maxParallelTools, preserve call order, and isolate mutating barriers", async () => {
  const delays = { r0: 35, r1: 5, r2: 25, r3: 20, r4: 5 };
  let active = 0, maxActive = 0;
  const finishOrder = [];
  const readTools = Object.keys(delays).map((name) => ({
    name,
    effect: "read",
    parameters: {},
    run: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, delays[name]));
      finishOrder.push(name);
      active--;
      return `result:${name}`;
    },
  }));
  const orderMsgs = [{ role: "user", content: "go" }];
  let round = 0;
  await runAgent({
    target: target(),
    messages: orderMsgs,
    tools: readTools,
    limits: { maxParallelTools: 3 },
    callModelImpl: async () => (++round === 1
      ? { toolCalls: Object.keys(delays).map((name, i) => ({ id: `id_${i}`, name, args: {} })) }
      : { text: "done" }),
  });
  assert.equal(maxActive, 3);
  assert.notDeepEqual(finishOrder, ["r0", "r1", "r2", "r3", "r4"]);
  const toolMessages = orderMsgs.filter((m) => m.role === "tool");
  assert.deepEqual(toolMessages.map((m) => m.content), ["result:r0", "result:r1", "result:r2", "result:r3", "result:r4"]);

  // Strict sequential barrier proof across local-write, node-state, and value-moving tools.
  const timeline = [];
  let runningCount = 0;
  const makeTool = (name, effect, ms) => ({
    name,
    effect,
    parameters: {},
    run: async () => {
      runningCount++;
      if (effect !== "read") assert.equal(runningCount, 1, `${effect} must execute alone`);
      timeline.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, ms));
      timeline.push(`end:${name}`);
      runningCount--;
      return `ok:${name}`;
    },
  });
  const barrierTools = [
    makeTool("read_a", "read", 25),
    makeTool("read_b", "read", 10),
    makeTool("write_local", "local-write", 15),
    makeTool("read_c", "read", 15),
    makeTool("mint_invoice", "node-state", 15),
    makeTool("read_d", "read", 15),
    makeTool("send_pay", "value-moving", 15),
    makeTool("read_e", "read", 10),
  ];
  const barrierMsgs = [{ role: "user", content: "sequence" }];
  let turn = 0;
  await runAgent({
    target: target(),
    messages: barrierMsgs,
    tools: barrierTools,
    hooks: { approve: () => true },
    callModelImpl: async () => (++turn === 1
      ? { toolCalls: barrierTools.map((tl, i) => ({ id: `b_${i}`, name: tl.name, args: {} })) }
      : { text: "all done" }),
  });
  assert.ok(timeline.indexOf("start:read_b") < timeline.indexOf("end:read_a"));
  assert.ok(timeline.indexOf("end:read_a") < timeline.indexOf("start:write_local"));
  assert.ok(timeline.indexOf("end:write_local") < timeline.indexOf("start:read_c"));
  assert.ok(timeline.indexOf("end:read_c") < timeline.indexOf("start:mint_invoice"));
  assert.ok(timeline.indexOf("end:mint_invoice") < timeline.indexOf("start:read_d"));
  assert.ok(timeline.indexOf("end:read_d") < timeline.indexOf("start:send_pay"));
  assert.ok(timeline.indexOf("end:send_pay") < timeline.indexOf("start:read_e"));
  assert.deepEqual(
    barrierMsgs.filter((m) => m.role === "tool").map((m) => m.name),
    barrierTools.map((tl) => tl.name),
  );
});

test("loop guard stops identical repeated tool calls at threshold, checkpoints cleanly, and notifies hook and bus", async () => {
  const defaults = agentLimits({});
  assert.equal(defaults.maxRepeatedToolCalls, 3);
  assert.equal(agentLimits({ agent: { maxRepeatedToolCalls: 0 } }).maxRepeatedToolCalls, 0);
  assert.equal(agentLimits({ agent: { maxRepeatedToolCalls: -1 } }).maxRepeatedToolCalls, 3);
  assert.equal(agentLimits({ agent: { maxRepeatedToolCalls: 5 } }).maxRepeatedToolCalls, 5);

  const bus = createEventBus();
  const context = createRunContext({ bus });
  let executions = 0;
  let checkpoints = 0;
  const hookEvents = [];
  const messages = [{ role: "user", content: "loop check" }];
  let step = 0;

  const out = await runAgent({
    target: target(),
    messages,
    context,
    tools: [{ name: "read_file", effect: "read", parameters: {}, run: () => (++executions, "same output") }],
    hooks: {
      onCheckpoint: () => { checkpoints++; },
      onLoopDetected: (info) => { hookEvents.push(info); },
    },
    callModelImpl: async () => ({
      toolCalls: [{ id: `tc_${++step}`, name: "read_file", args: { path: "src/agent.mjs", secret: "HIDDEN" } }],
      providerState: { api: "responses", baseURL: "http://127.0.0.1:1/v1", model: "m", output: [{ type: "function_call" }] },
    }),
  });

  assert.equal(step, 3);
  assert.equal(executions, 2);
  assert.match(out, /^\[stopped: loop detected/);
  assert.match(out, /read_file/);
  assert.match(out, /switch models|clarify instructions|inspect the previous tool result/i);
  assert.doesNotMatch(out, /HIDDEN/);
  assert.equal(messages.at(-1).content, out);
  assert.equal(checkpoints, 3);
  // No assistant message in messages has dangling toolCalls without paired tool results.
  const dangling = messages.filter((m) => m.role === "assistant" && m.toolCalls?.length).flatMap((m) => m.toolCalls.map((tc) => tc.id));
  const toolResultIds = messages.filter((m) => m.role === "tool").map((m) => m.toolCallId);
  assert.deepEqual(dangling, toolResultIds);
  assert.equal(messages.some((m) => m.providerState?.api === "responses" && m.toolCalls?.length === 0), false);

  assert.deepEqual(hookEvents, [{ tool: "read_file", pattern: "repeat", repeats: 3 }]);
  const busEvents = bus.replay(0);
  const loopEvent = busEvents.find((e) => e.type === "agent.loop_detected");
  assert.deepEqual(loopEvent.data, { tool: "read_file", pattern: "repeat", repeats: 3 });
  assert.equal(JSON.stringify(bus.snapshot()).includes("HIDDEN"), false);
  const finished = busEvents.find((e) => e.type === "run.finished");
  assert.equal(finished.data.outcome, "error");
});

test("loop guard canonicalizes object keys across repeated calls and stops mid-turn repeats", async () => {
  let runs = 0;
  const argVariants = [
    { a: 1, b: 2, nested: { z: 9, a: 1 }, list: [{ y: 2, x: 1 }, undefined], opt: undefined, when: new Date(0) },
    { b: 2, nested: { a: 1, z: 9 }, list: [{ x: 1, y: 2 }, undefined], a: 1, when: new Date(0) },
    { nested: { z: 9, a: 1 }, a: 1, b: 2, when: new Date(0), list: [{ y: 2, x: 1 }, null] },
  ];
  let idx = 0;
  const messages = [{ role: "user", content: "canonical" }];
  const out = await runAgent({
    target: target(),
    messages,
    tools: [{ name: "query_data", effect: "read", parameters: {}, run: () => (++runs, "ok") }],
    callModelImpl: async () => ({
      toolCalls: [{ id: `k_${idx}`, name: "query_data", args: argVariants[idx++] }],
    }),
  });
  assert.equal(runs, 2);
  assert.match(out, /^\[stopped: loop detected/);

  // Same-turn triple identical calls stop before executing the 3rd and keep the 2 executed results paired.
  let batchRuns = 0;
  const batchMsgs = [{ role: "user", content: "batch" }];
  const batchOut = await runAgent({
    target: target(),
    messages: batchMsgs,
    tools: [{ name: "read_file", effect: "read", parameters: {}, run: () => `r${++batchRuns}` }],
    callModelImpl: async () => ({
      toolCalls: [
        { id: "b1", name: "read_file", args: { path: "same.mjs" } },
        { id: "b2", name: "read_file", args: { path: "same.mjs" } },
        { id: "b3", name: "read_file", args: { path: "same.mjs" } },
      ],
    }),
  });
  assert.equal(batchRuns, 2);
  assert.match(batchOut, /^\[stopped: loop detected/);
  assert.deepEqual(batchMsgs[1].toolCalls.map((tc) => tc.id), ["b1", "b2"]);
  assert.deepEqual(batchMsgs.filter((m) => m.role === "tool").map((m) => m.toolCallId), ["b1", "b2"]);
});

test("loop guard detects alternating 2-tool cycles and ignores legitimate varying-arg calls or disabled limit", async () => {
  // Alternating cycle: A -> B -> A -> B -> A -> B stops before executing the 6th call (3rd B).
  const bus = createEventBus();
  const context = createRunContext({ bus });
  const executed = [];
  let turn = 0;
  const sequence = ["tool_a", "tool_b", "tool_a", "tool_b", "tool_a", "tool_b", "tool_a"];
  const cycleMsgs = [{ role: "user", content: "cycle" }];
  const cycleOut = await runAgent({
    target: target(),
    messages: cycleMsgs,
    context,
    tools: [
      { name: "tool_a", effect: "read", parameters: {}, run: () => (executed.push("tool_a"), "a") },
      { name: "tool_b", effect: "read", parameters: {}, run: () => (executed.push("tool_b"), "b") },
    ],
    callModelImpl: async () => ({
      toolCalls: [{ id: `c_${turn}`, name: sequence[turn++], args: { fixed: true } }],
    }),
  });
  assert.deepEqual(executed, ["tool_a", "tool_b", "tool_a", "tool_b", "tool_a"]);
  assert.match(cycleOut, /^\[stopped: loop detected/);
  assert.match(cycleOut, /tool_a <-> tool_b/);
  const cycleEvent = bus.replay(0).find((e) => e.type === "agent.loop_detected");
  assert.deepEqual(cycleEvent.data, { tool: "tool_b", pattern: "alternating", repeats: 3 });

  // Same tool called 6 times with DIFFERENT paths must NOT trigger loop detection.
  const paths = ["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs", "f.mjs"];
  const readPaths = [];
  let pathStep = 0;
  const okOut = await runAgent({
    target: target(),
    messages: [{ role: "user", content: "read files" }],
    tools: [{ name: "read_file", effect: "read", parameters: {}, run: ({ path }) => (readPaths.push(path), `content:${path}`) }],
    callModelImpl: async () => (pathStep < paths.length
      ? { toolCalls: [{ id: `p_${pathStep}`, name: "read_file", args: { path: paths[pathStep++] } }] }
      : { text: "read all 6 files" }),
  });
  assert.equal(okOut, "read all 6 files");
  assert.deepEqual(readPaths, paths);

  // maxRepeatedToolCalls: 0 disables loop detection completely.
  let disabledRuns = 0;
  let disabledStep = 0;
  const disabledOut = await runAgent({
    target: target(),
    messages: [{ role: "user", content: "repeat allowed" }],
    limits: agentLimits({ agent: { maxRepeatedToolCalls: 0 } }),
    tools: [{ name: "read_file", effect: "read", parameters: {}, run: () => (++disabledRuns, "ok") }],
    callModelImpl: async () => (++disabledStep <= 5
      ? { toolCalls: [{ id: `d_${disabledStep}`, name: "read_file", args: { path: "same.mjs" } }] }
      : { text: "completed 5 repeats" }),
  });
  assert.equal(disabledRuns, 5);
  assert.equal(disabledOut, "completed 5 repeats");

  // Broken cycle (A, B, A, C, A, B) is NOT a repeating 2-step loop.
  const brokenSeq = ["tool_a", "tool_b", "tool_a", "tool_c", "tool_a", "tool_b"];
  let brokenIdx = 0;
  const brokenOut = await runAgent({
    target: target(),
    messages: [{ role: "user", content: "broken cycle" }],
    tools: ["tool_a", "tool_b", "tool_c"].map((name) => ({ name, effect: "read", parameters: {}, run: () => "ok" })),
    callModelImpl: async () => (brokenIdx < brokenSeq.length
      ? { toolCalls: [{ id: `x_${brokenIdx}`, name: brokenSeq[brokenIdx++], args: {} }] }
      : { text: "broken cycle ok" }),
  });
  assert.equal(brokenOut, "broken cycle ok");

  // Event bus registers agent.loop_detected and strips unapproved fields like secret/args.
  const sanitizeBus = createEventBus();
  const sanitizeCtx = createRunContext({ bus: sanitizeBus });
  sanitizeBus.emit(sanitizeCtx, "agent.loop_detected", { tool: "read_file", pattern: "repeat", repeats: 3, args: { secret: "LEAK" }, secret: "LEAK" });
  const recorded = sanitizeBus.replay(0).find((e) => e.type === "agent.loop_detected");
  assert.deepEqual(recorded.data, { tool: "read_file", pattern: "repeat", repeats: 3 });
  assert.equal(JSON.stringify(sanitizeBus.snapshot()).includes("LEAK"), false);
});
