// Model adapters. Responses, Chat Completions and Messages behind one canonical interface.
//
// Canonical message shapes used everywhere else in the app:
//   { role: "user",      content: string }
//   { role: "assistant", content: string, toolCalls?: [{ id, name, args }] }
//   { role: "tool",      toolCallId, name, content: string }
//
// callModel(...) returns: { text: string, toolCalls: [{ id, name, args }] }
//
// Requests stream (SSE) so the first byte arrives immediately. This avoids
// undici's headers timeout when a slow local model (e.g. a cold-loaded Ollama
// model) buffers its whole non-streamed response, and lets us surface tokens
// live via the optional onDelta(piece) callback.

import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { wait, throwIfAborted } from "./runtime.mjs";
import { isLocalProvider, isOllama } from "./local-models.mjs";

const ANTHROPIC_VERSION = "2023-06-01";
const REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TOKENS = 4096;

export async function callModel({ provider, model, apiKey, system, messages, tools, onDelta, onReasoning, signal }) {
  if (provider.api === "anthropic") {
    return callAnthropic({ provider, model, apiKey, system, messages, tools, onDelta, signal });
  }
  if (provider.api === "responses") return callResponses({ provider, model, apiKey, system, messages, tools, onDelta, signal });
  if (provider.api === "openai") {
    return callOpenAI({ provider, model, apiKey, system, messages, tools, onDelta, onReasoning, signal });
  }
  throw new Error(`unsupported provider api: ${provider.api}`);
}

// POST a streaming request using node:http(s) rather than fetch. fetch (undici)
// enforces a headers timeout we cannot disable without a dependency, which a
// slow cold-loading local model trips before its first byte. Raw http lets us
// wait. Resolves with the response stream (utf8) once status is 2xx.
function openStream(urlString, headers, body, signal) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlString);
    } catch {
      return reject(new Error(`bad URL: ${urlString}`));
    }
    if (!["https:", "http:"].includes(u.protocol)) return reject(new Error("unsupported URL protocol"));
    const lib = u.protocol === "https:" ? https : http;
    const payload = JSON.stringify({ stream: true, ...body });
    const req = lib.request(
      {
        method: "POST",
        signal,
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      async (res) => {
        res.setEncoding("utf8");
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errBody = "";
          try { for await (const c of res) { errBody += c; if (errBody.length > 8192) { res.destroy(); break; } } } catch (err) { reject(err); return; }
          const err = new Error(`${urlString} -> HTTP ${res.statusCode}: ${errBody.slice(0, 800)}`);
          err.statusCode = res.statusCode;
          const ra = res.headers["retry-after"];
          if (ra) {
            const ms = /^\d+$/.test(ra) ? Number(ra) * 1000 : Date.parse(ra) - Date.now();
            if (ms > 0) err.retryAfter = ms;
          }
          reject(err);
          return;
        }
        resolve(res);
      },
    );
    req.on("error", (err) => {
      const e = new Error(`network error calling ${urlString}: ${err.code || err.message}`);
      e.code = err.code;
      reject(e);
    });
    // Allow slow local model loads; guard only against a fully dead socket.
    req.setTimeout(REQUEST_TIMEOUT_MS, () =>
      req.destroy(new Error(`request timed out after ${REQUEST_TIMEOUT_MS}ms`)),
    );
    req.write(payload);
    req.end();
  });
}

// Retry openStream on transient failures (rate limits, gateway/5xx, dropped
// sockets) with exponential backoff, honouring a Retry-After header when the
// server sends one. Non-retryable errors (4xx other than 429, bad key) throw
// immediately.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"]);
export const isRetryable = err => RETRYABLE_STATUS.has(err?.statusCode) || RETRYABLE_CODES.has(err?.code);
const MAX_HTTP_RETRIES = 3;

async function openStreamRetry(urlString, headers, body, signal) {
  let lastErr;
  for (let a = 0; a <= MAX_HTTP_RETRIES; a++) {
    try {
      throwIfAborted(signal);
      return await openStream(urlString, headers, body, signal);
    } catch (err) {
      lastErr = err;
      const retryable = !signal?.aborted && isRetryable(err) && err.code !== "ECONNREFUSED";
      if (!retryable || a === MAX_HTTP_RETRIES) throw err;
      const delay = Math.min(err.retryAfter || 500 * 2 ** a, 30_000);
      await wait(delay, signal);
    }
  }
  throw lastErr;
}

// Lightweight, token-free reachability probe for /provider health.
export function providerHealth(provider, apiKey, timeoutMs = 5000) {
  const target =
    provider.api === "anthropic" ? `${provider.baseURL}/v1/models` : `${provider.baseURL}/models`;
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(target);
    } catch {
      return resolve({ ok: false, detail: "bad baseURL" });
    }
    const lib = u.protocol === "https:" ? https : http;
    const headers = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (provider.api === "anthropic" && apiKey) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = ANTHROPIC_VERSION;
    }
    const req = lib.request(
      { method: "GET", hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search, headers },
      (res) => {
        res.resume();
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        resolve({ ok, detail: `HTTP ${res.statusCode}${apiKey ? "" : " (no key)"}` });
      },
    );
    req.on("error", (err) => resolve({ ok: false, detail: err.code || err.message }));
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.end();
  });
}

// Yield SSE data payloads (the part after "data:"), skipping comments and blank
// lines. Stops at the "[DONE]" sentinel.
export async function* sseEvents(res) {
  let buf = "";
  let data = [], eventChars = 0;
  for await (const chunk of res) {
    buf += chunk;
    if (buf.length > 10_000_000) throw new Error("SSE event exceeds size limit");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line) {
        if (data.length) { const payload = data.join("\n"); data = []; eventChars = 0; yield payload; if (payload === "[DONE]") return; }
      } else if (line.startsWith("data:")) {
        eventChars += line.length;
        if (eventChars > 10_000_000) throw new Error("SSE event exceeds size limit");
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  if (buf.startsWith("data:")) data.push(buf.slice(5).replace(/^ /, ""));
  if (data.length) yield data.join("\n");
}

function eventJSON(data) {
  const ev = JSON.parse(data);
  if (ev.error || ev.type === "error") throw new Error(ev.error?.message || ev.message || "provider stream error");
  return ev;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const input = Number(raw.input_tokens ?? raw.prompt_tokens) || 0;
  const output = Number(raw.output_tokens ?? raw.completion_tokens) || 0;
  const usage = { input_tokens: input, output_tokens: output };
  const cacheRead = raw.cache_read_tokens ?? raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens;
  const cacheWrite = raw.cache_write_tokens ?? raw.cache_creation_input_tokens;
  if (Number.isFinite(cacheRead)) usage.cache_read_tokens = cacheRead;
  if (Number.isFinite(cacheWrite)) usage.cache_write_tokens = cacheWrite;
  return usage;
}

// ---- OpenAI Chat Completions (and compatible servers: Ollama, Groq, ...) ----

function toOpenAIUserContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((b) => {
    if (b?.type === "image" && b.mediaType && b.dataBase64) {
      return { type: "image_url", image_url: { url: `data:${b.mediaType};base64,${b.dataBase64}` } };
    }
    return b;
  });
}

function toResponsesUserContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((b) => {
    if (b?.type === "text") return { type: "input_text", text: b.text };
    if (b?.type === "image" && b.mediaType && b.dataBase64) {
      return { type: "input_image", image_url: `data:${b.mediaType};base64,${b.dataBase64}` };
    }
    return b;
  });
}

function toAnthropicUserContent(content) {
  if (!Array.isArray(content)) return [{ type: "text", text: content }];
  return content.map((b) => {
    if (b?.type === "image" && b.mediaType && b.dataBase64 && !b.source) {
      return { type: "image", source: { type: "base64", media_type: b.mediaType, data: b.dataBase64 } };
    }
    return { ...b };
  });
}

function toOpenAIMessages(system, messages, provider, model) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: toOpenAIUserContent(m.content) });
    } else if (m.role === "assistant") {
      const msg = { role: "assistant", content: m.content || "" };
      const state = m.providerState;
      if (provider.preserveReasoning && state?.api === "openai" && state.baseURL === provider.baseURL && state.model === model && typeof state.reasoningContent === "string") {
        msg.reasoning_content = state.reasoningContent;
      }
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
        }));
      }
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
  }
  return out;
}

function openAIProviderState(provider, model, reasoningContent) {
  if (!provider.preserveReasoning || typeof reasoningContent !== "string" || !reasoningContent) return undefined;
  return { api: "openai", baseURL: provider.baseURL, model, reasoningContent };
}

// Some local servers occasionally accept a request and never stream a byte.
// With provider.idleTimeoutMs set, a silent stream is abandoned and retried,
// but only while nothing has been shown to the user, so output never repeats.
const IDLE_RETRIES = 2;

async function callOpenAI(args) {
  const idle = args.provider.idleTimeoutMs;
  if (idle === undefined) return callOpenAIOnce(args);
  if (!Number.isSafeInteger(idle) || idle < 1) throw new Error("idleTimeoutMs must be a positive integer");
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(args.signal);
    const ctl = new AbortController();
    const forward = () => ctl.abort(args.signal.reason);
    args.signal?.addEventListener("abort", forward, { once: true });
    let timer, stalled = false, shown = false;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctl.abort(new Error("idle")); }, idle); };
    arm();
    try {
      return await callOpenAIOnce({ ...args, signal: ctl.signal, onChunk: arm, onDelta: d => { shown = true; args.onDelta?.(d); } });
    } catch (err) {
      if (!stalled || args.signal?.aborted) throw err;
      if (shown || attempt >= IDLE_RETRIES) throw new Error(`model stream stalled: no data for ${idle}ms${shown ? " after partial output" : ` in ${attempt + 1} attempts`}`);
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", forward);
    }
  }
}

async function callOpenAIOnce({ provider, model, apiKey, system, messages, tools, onDelta, onReasoning, onChunk, signal }) {
  const headers = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const body = { model, messages: toOpenAIMessages(system, messages, provider, model) };
  if (provider.maxOutputTokens !== undefined) {
    if (!Number.isSafeInteger(provider.maxOutputTokens) || provider.maxOutputTokens < 1) throw new Error('maxOutputTokens must be a positive integer');
    body[provider.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = provider.maxOutputTokens;
  }
  if (provider.reasoningEffort !== undefined) body.reasoning_effort = provider.reasoningEffort;
  if (provider.includeUsage && provider.stream !== false) body.stream_options = { include_usage: true };
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = "auto";
  }
  // provider.stream === false: some local servers (QVAC) report generation
  // errors as an HTTP status only when not streaming, and hang when streaming.
  if (provider.stream === false) body.stream = false;

  let res;
  try {
    res = await openStreamRetry(`${provider.baseURL}/chat/completions`, headers, body, signal);
  } catch (err) {
    // Local servers answer 404 for a model that was never pulled/loaded.
    if (err.statusCode === 404 && isLocalProvider(provider)) err.message = `model "${model}" is not installed on ${provider.baseURL} — pick an installed one with /models${isOllama(undefined, provider) ? ` or run \`ollama pull ${model}\`` : ""}\n${err.message}`;
    if (err.code === "ECONNREFUSED" && isLocalProvider(provider)) err.message = `local model server not reachable at ${provider.baseURL}${isOllama(undefined, provider) ? " — start Ollama with `ollama serve`" : " — start your local inference server and check its address"}\n${err.message}`;
    throw err;
  }

  if (body.stream === false) return completionResult(res, provider, model, onDelta, onChunk);
  let text = "", reasoningContent = "";
  let complete = false, usage, incomplete;
  const calls = []; // accumulated by streamed tool_call index
  for await (const data of sseEvents(res)) {
    onChunk?.();
    if (data === "[DONE]") { complete = true; break; }
    const json = eventJSON(data);
    if (json.usage) usage = normalizeUsage(json.usage);
    const reason = json.choices?.[0]?.finish_reason;
    if (reason === "content_filter") throw new Error(`model response incomplete: ${reason}`);
    if (reason === "length") incomplete = "length";
    if (reason) complete = true;
    const delta = json.choices?.[0]?.delta;
    if (!delta) continue;
    if (delta.content) {
      text += delta.content;
      onDelta?.(delta.content);
    }
    // Reasoning deltas (Ollama `reasoning`, vLLM/DeepSeek `reasoning_content`) are shown live, never added to the answer.
    const thought = delta.reasoning ?? delta.reasoning_content;
    if (typeof thought === "string" && thought) { reasoningContent += thought; onReasoning?.(thought); }
    for (const tcd of delta.tool_calls || []) {
      const i = tcd.index ?? 0;
      calls[i] ??= { id: tcd.id, name: "", args: "" };
      if (tcd.id) calls[i].id = tcd.id;
      if (tcd.function?.name) calls[i].name = tcd.function.name;
      if (tcd.function?.arguments) calls[i].args += tcd.function.arguments;
    }
  }

  if (!complete) throw new Error("provider stream ended before completion");
  const providerState = openAIProviderState(provider, model, reasoningContent);
  // Never parse or execute even apparently valid tool calls from a truncated turn.
  if (incomplete) return { text, toolCalls: [], usage, incomplete, ...(providerState ? { providerState } : {}),
    completionHint: isOllama(undefined, provider)
      ? 'Ollama: check the loaded context with ollama ps; maxOutputTokens controls output, not context. Use /compact or /reset to shorten history, or configure num_ctx in an Ollama Modelfile.'
      : 'Check provider maxOutputTokens and the model context window; use /compact or /reset to shorten history.' };
  const toolCalls = calls
    .filter((c) => c && c.name)
    .map((c) => ({ id: c.id || randomUUID(), name: c.name, args: parseArgs(c.args) }));
  return { text, toolCalls, usage, ...(providerState ? { providerState } : {}) };
}

async function completionResult(res, provider, model, onDelta, onChunk) {
  let raw = "";
  for await (const part of res) { raw += part; onChunk?.(); }
  const json = eventJSON(raw);
  const choice = json.choices?.[0];
  if (!choice?.message) throw new Error("provider returned no completion");
  const usage = normalizeUsage(json.usage);
  const text = typeof choice.message.content === "string" ? choice.message.content : "";
  const reasoningContent = choice.message.reasoning ?? choice.message.reasoning_content;
  const providerState = openAIProviderState(provider, model, reasoningContent);
  if (choice.finish_reason === "content_filter") throw new Error("model response incomplete: content_filter");
  if (choice.finish_reason === "length") return { text, toolCalls: [], usage, incomplete: "length", ...(providerState ? { providerState } : {}),
    completionHint: "Check provider maxOutputTokens and the model context window; use /compact or /reset to shorten history." };
  if (text) onDelta?.(text);
  const toolCalls = (choice.message.tool_calls || []).filter(c => c?.function?.name)
    .map(c => ({ id: c.id || randomUUID(), name: c.function.name, args: parseArgs(c.function.arguments) }));
  return { text, toolCalls, usage, ...(providerState ? { providerState } : {}) };
}

function parseArgs(raw) {
  const args = typeof raw === "string" ? JSON.parse(raw || "{}") : raw ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("model returned invalid tool arguments: expected JSON object");
  return args;
}

// ---- Responses API: retain every native output item for stateless reasoning ----
async function callResponses({ provider, model, apiKey, system, messages, tools, onDelta, signal }) {
  const input = [];
  for (const m of messages) {
    if (m.role === "user") input.push({ role: "user", content: toResponsesUserContent(m.content) });
    else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.toolCallId, output: String(m.content) });
    else if (m.role === "assistant") {
      if (m.providerState?.api === "responses" && m.providerState.baseURL === provider.baseURL && m.providerState.model === model) input.push(...m.providerState.output);
      else {
        if (m.content) input.push({ role: "assistant", content: m.content });
        for (const tc of m.toolCalls || []) input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) });
      }
    }
  }
  const body = { model, input, store: false, instructions: system,
    tools: (tools || []).map(t => ({ type: "function", ...t, strict: false })),
    include: ["reasoning.encrypted_content"],
  };
  if (provider.maxOutputTokens) body.max_output_tokens = provider.maxOutputTokens;
  if (provider.reasoningEffort) body.reasoning = { effort: provider.reasoningEffort };
  const res = await openStreamRetry(`${provider.baseURL.replace(/\/$/, "")}/responses`, apiKey ? { authorization: `Bearer ${apiKey}` } : {}, body, signal);
  let text = "", response;
  for await (const data of sseEvents(res)) {
    if (data === "[DONE]") break;
    const ev = eventJSON(data);
    if (ev.type === "response.output_text.delta") { text += ev.delta; onDelta?.(ev.delta); }
    if (ev.type === "response.failed" || ev.type === "response.incomplete") throw new Error(ev.response?.error?.message || `model response incomplete: ${ev.response?.incomplete_details?.reason || ev.type}`);
    if (ev.type === "response.completed") response = ev.response;
  }
  if (!response || response.status !== "completed") throw new Error("Responses stream ended before completion");
  const output = response.output || [];
  if (!text) { text = output.filter(x => x.type === "message").flatMap(x => x.content || []).filter(x => x.type === "output_text" || x.type === "refusal").map(x => x.text || x.refusal).join(""); if (text) onDelta?.(text); }
  return { text, usage: normalizeUsage(response.usage),
    toolCalls: output.filter(x => x.type === "function_call").map(x => ({ id: x.call_id, name: x.name, args: parseArgs(x.arguments) })),
    providerState: { api: "responses", baseURL: provider.baseURL, model, output },
  };
}

// ---- Anthropic Messages API ----

function hasCacheableBlock(msg) {
  return Boolean(msg?.content?.some((b) => b.type !== "text" || Boolean(b.text)));
}

function markCacheBlock(msg) {
  if (!msg?.content?.length) return false;
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const b = msg.content[i];
    if (b.type === "text" && !b.text) continue;
    msg.content[i] = { ...b, cache_control: { type: "ephemeral" } };
    return true;
  }
  return false;
}

function toAnthropicSystem(system, { cache = true } = {}) {
  if (!system) return undefined;
  if (typeof system === "string") {
    if (!system.length) return undefined;
    return cache ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system;
  }
  if (Array.isArray(system) && system.length) {
    return system.map((b, i) => (cache && i === system.length - 1 ? { ...b, cache_control: { type: "ephemeral" } } : { ...b }));
  }
  return undefined;
}

function toAnthropicMessages(messages, { cache = true } = {}) {
  const raw = [];
  for (const m of messages) {
    if (m.role === "user") {
      raw.push({ role: "user", content: toAnthropicUserContent(m.content) });
    } else if (m.role === "assistant") {
      const blocks = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls || []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args ?? {} });
      }
      raw.push({ role: "assistant", content: blocks });
    } else if (m.role === "tool") {
      raw.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content }],
      });
    }
  }
  // Anthropic requires alternating roles; collapse consecutive same-role
  // messages (e.g. parallel tool results) into one.
  const merged = [];
  for (const msg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.role === msg.role) last.content.push(...msg.content);
    else merged.push({ role: msg.role, content: [...msg.content] });
  }
  if (cache && merged.length) {
    // Keep up to 2 message breakpoints (previous stable user/tool turn + active tail)
    // so total breakpoints stay <= 4 (system + tools + 2 messages).
    const userIndices = [];
    for (let i = 0; i < merged.length; i++) {
      if (merged[i].role === "user" && hasCacheableBlock(merged[i])) userIndices.push(i);
    }
    if (userIndices.length >= 2) markCacheBlock(merged[userIndices[userIndices.length - 2]]);
    if (userIndices.length >= 1) markCacheBlock(merged[userIndices[userIndices.length - 1]]);
    if (merged.at(-1)?.role === "assistant") markCacheBlock(merged.at(-1));
  }
  return merged;
}

async function callAnthropic({ provider, model, apiKey, system, messages, tools, onDelta, signal }) {
  if (!apiKey) {
    throw new Error(`missing API key for anthropic: run \`bitcode login anthropic\`, set ${provider.keyEnv}, or pick a local model with /models`);
  }
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const caching = provider.promptCaching !== false;

  const body = {
    model,
    max_tokens: provider.maxOutputTokens || DEFAULT_MAX_TOKENS,
    messages: toAnthropicMessages(messages, { cache: caching }),
  };
  const anthropicSystem = toAnthropicSystem(system, { cache: caching });
  if (anthropicSystem !== undefined) body.system = anthropicSystem;
  if (tools?.length) {
    body.tools = tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(caching && i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
  }

  const res = await openStreamRetry(`${provider.baseURL}/v1/messages`, headers, body, signal);

  let text = "";
  let complete = false;
  let usage = {}, hasUsage = false;
  const blocks = []; // by content-block index
  for await (const data of sseEvents(res)) {
    const ev = eventJSON(data);
    if (ev.type === "message_stop") complete = true;
    if (ev.type === "message_start" && ev.message?.usage) { usage = { ...ev.message.usage }; hasUsage = true; }
    if (ev.usage) { usage = { ...usage, ...ev.usage }; hasUsage = true; }
    if (ev.delta?.stop_reason === "max_tokens") throw new Error("model response incomplete: max_tokens");
    if (ev.type === "content_block_start") {
      blocks[ev.index] = { ...ev.content_block, json: "" };
    } else if (ev.type === "content_block_delta") {
      const d = ev.delta;
      if (d.type === "text_delta") {
        text += d.text;
        onDelta?.(d.text);
      } else if (d.type === "input_json_delta") {
        blocks[ev.index].json += d.partial_json;
      }
    }
  }

  if (!complete) throw new Error("Anthropic stream ended before message_stop");
  const toolCalls = blocks
    .filter((b) => b && b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, args: parseArgs(b.json || b.input) }));
  return { text, toolCalls, usage: hasUsage ? normalizeUsage(usage) : {} };
}
