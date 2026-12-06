// Models each provider offers and their capabilities, for the model picker,
// diagnostics, and context-window budgeting.
import { isLocalProvider, listLocalModels, describeLocalModel } from "./local-models.mjs";

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "qvac", "llamacpp", "vllm", "jan", "koboldcpp", "textgen"]);

const DEFAULT_CLOUD_CAPABILITIES = Object.freeze({
  contextWindow: 128_000,
  maxOutputTokens: null,
  tools: true,
  images: false,
  reasoning: false,
  caching: false,
});

const DEFAULT_LOCAL_CAPABILITIES = Object.freeze({
  contextWindow: 8_192,
  maxOutputTokens: null,
  tools: true,
  images: false,
  reasoning: false,
  caching: false,
});

// Ordered from most specific to broadest within each vendor family.
export const MODEL_CAPABILITY_REGISTRY = [
  // Anthropic Claude 4 / 3.7 / 3.5 / 3
  { match: /^claude-(?:opus-4[-.](?:5|6)|4[-.](?:5|6)-opus)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 64_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^claude-(?:opus-4|4-opus)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 32_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^claude-(?:sonnet-4|haiku-4|4(?:\.\d+)?-(?:sonnet|haiku))/, capabilities: { contextWindow: 200_000, maxOutputTokens: 64_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^claude-3-7-sonnet/, capabilities: { contextWindow: 200_000, maxOutputTokens: 64_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^claude-3-5-(?:sonnet|haiku)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 8_192, tools: true, images: true, reasoning: false, caching: true } },
  { match: /^claude-3-/, capabilities: { contextWindow: 200_000, maxOutputTokens: 4_096, tools: true, images: true, reasoning: false, caching: true } },

  // OpenAI GPT-6 / GPT-5 / GPT-4.1 / GPT-4o / o-series
  { match: /^gpt-(?:5|6)(?:$|-|\.)/, capabilities: { contextWindow: 400_000, maxOutputTokens: 128_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^gpt-4\.1(?:$|-)/, capabilities: { contextWindow: 1_047_576, maxOutputTokens: 32_768, tools: true, images: true, reasoning: false, caching: true } },
  { match: /^(?:chatgpt-)?gpt-4o(?:$|-)/, capabilities: { contextWindow: 128_000, maxOutputTokens: 16_384, tools: true, images: true, reasoning: false, caching: true } },
  { match: /^gpt-4-(?:turbo|vision)/, capabilities: { contextWindow: 128_000, maxOutputTokens: 4_096, tools: true, images: true, reasoning: false, caching: false } },
  { match: /^gpt-4(?:$|-)/, capabilities: { contextWindow: 128_000, maxOutputTokens: 4_096, tools: true, images: false, reasoning: false, caching: false } },
  { match: /^gpt-3\.5/, capabilities: { contextWindow: 16_385, maxOutputTokens: 4_096, tools: true, images: false, reasoning: false, caching: false } },
  { match: /^o4(?:-|$)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 100_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^o3-mini(?:-|$)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 100_000, tools: true, images: false, reasoning: true, caching: true } },
  { match: /^o3(?:-|$)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 100_000, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^o1-(?:mini|preview)(?:-|$)/, capabilities: { contextWindow: 128_000, maxOutputTokens: 65_536, tools: false, images: false, reasoning: true, caching: false } },
  { match: /^o1(?:-|$)/, capabilities: { contextWindow: 200_000, maxOutputTokens: 100_000, tools: true, images: true, reasoning: true, caching: true } },

  // Google Gemini 3 / 2.5 / 2 / 1.5
  { match: /^gemini-(?:2\.5|3)(?:$|-|\.)/, capabilities: { contextWindow: 1_048_576, maxOutputTokens: 65_536, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^gemini-2(?:\.0)?-.*thinking/, capabilities: { contextWindow: 1_048_576, maxOutputTokens: 65_536, tools: true, images: true, reasoning: true, caching: true } },
  { match: /^gemini-2(?:\.0)?(?:$|-)/, capabilities: { contextWindow: 1_048_576, maxOutputTokens: 8_192, tools: true, images: true, reasoning: false, caching: true } },
  { match: /^gemini-1\.5-pro/, capabilities: { contextWindow: 2_097_152, maxOutputTokens: 8_192, tools: true, images: true, reasoning: false, caching: true } },
  { match: /^gemini-1\.5-/, capabilities: { contextWindow: 1_048_576, maxOutputTokens: 8_192, tools: true, images: true, reasoning: false, caching: true } },

  // Kimi / Moonshot
  { match: /^(?:kimi-)?k3(?:\.\d+)?(?:$|-)/, capabilities: { contextWindow: 262_144, maxOutputTokens: 32_768, tools: true, images: true, reasoning: true, caching: false } },
  { match: /^(?:kimi-k2(?:\.[67])?|kimi-for-coding)/, capabilities: { contextWindow: 262_144, maxOutputTokens: 32_768, tools: true, images: false, reasoning: true, caching: false } },
  { match: /^(?:kimi-k2|moonshot)/, capabilities: { contextWindow: 131_072, maxOutputTokens: 32_768, tools: true, images: false, reasoning: true, caching: false } },

  // DeepSeek / Llama / Qwen / GPT-OSS (cloud)
  { match: /^deepseek-(?:r1|reasoner)/, capabilities: { contextWindow: 131_072, maxOutputTokens: 32_768, tools: true, images: false, reasoning: true, caching: false } },
  { match: /^deepseek-(?:v3|chat)/, capabilities: { contextWindow: 131_072, maxOutputTokens: 8_192, tools: true, images: false, reasoning: false, caching: false } },
  { match: /^llama-?4/, capabilities: { contextWindow: 131_072, maxOutputTokens: 8_192, tools: true, images: true, reasoning: false, caching: false } },
  { match: /^llama-?3\.[123]/, capabilities: { contextWindow: 131_072, maxOutputTokens: 8_192, tools: true, images: (id) => /vision/.test(id), reasoning: false, caching: false } },
  { match: /^(?:qwen-?3|qwq)/, capabilities: { contextWindow: 131_072, maxOutputTokens: 32_768, tools: true, images: (id) => /-vl\b/.test(id), reasoning: true, caching: false } },
  { match: /^qwen-?2\.5/, capabilities: { contextWindow: 131_072, maxOutputTokens: 8_192, tools: true, images: (id) => /-vl\b/.test(id), reasoning: false, caching: false } },
  { match: /^gpt-oss/, capabilities: { contextWindow: 131_072, maxOutputTokens: 32_768, tools: true, images: false, reasoning: true, caching: false } },
];

const LOCAL_VISION_RE = /\b(?:llava|pixtral|moondream|minicpm-v|gemma-?[34]|llama-?4|bakllava)\b|-vl(?:$|:|-)|vision/i;
const LOCAL_REASONING_RE = /\b(?:deepseek-r1|qwq|qwen3|gpt-oss)\b|reasoning|thinking/i;

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function normalizeModelName(modelId) {
  const raw = String(modelId || "").trim().toLowerCase();
  const base = (raw.includes("/") ? raw.split("/").pop() : raw).split(":")[0];
  return base.startsWith("claude-") ? base.replace(/(\d)\.(\d)/g, "$1-$2") : base;
}

function isLocalTarget(providerName, provider) {
  if (provider) return isLocalProvider(provider);
  return LOCAL_PROVIDERS.has(String(providerName || "").toLowerCase());
}

function parseOllamaParameters(params) {
  if (typeof params !== "string") return null;
  const m = /\bnum_ctx\s+(\d+)/i.exec(params);
  return m ? positiveInt(m[1]) : null;
}

function modelInfoContext(modelInfo) {
  if (!modelInfo || typeof modelInfo !== "object") return null;
  for (const [k, v] of Object.entries(modelInfo)) {
    if (k.endsWith(".context_length")) {
      const n = positiveInt(v);
      if (n) return n;
    }
  }
  return null;
}

function extractLiveCapabilities(liveMeta) {
  if (!liveMeta || typeof liveMeta !== "object") return { hasLive: false };
  const patch = {};
  let hasLive = false;

  const ctx = positiveInt(liveMeta.num_ctx)
    ?? positiveInt(liveMeta.options?.num_ctx)
    ?? parseOllamaParameters(liveMeta.parameters)
    ?? positiveInt(liveMeta.loaded_context_length)
    ?? positiveInt(liveMeta.context_length)
    ?? positiveInt(liveMeta.top_provider?.context_length)
    ?? positiveInt(liveMeta.max_context_length)
    ?? positiveInt(liveMeta.contextWindow)
    ?? positiveInt(liveMeta.n_ctx)
    ?? positiveInt(liveMeta.max_input_tokens)
    ?? modelInfoContext(liveMeta.model_info);
  if (ctx !== null) { patch.contextWindow = ctx; hasLive = true; }

  const out = positiveInt(liveMeta.max_output_tokens)
    ?? positiveInt(liveMeta.maxOutputTokens)
    ?? positiveInt(liveMeta.top_provider?.max_completion_tokens)
    ?? positiveInt(liveMeta.max_completion_tokens)
    ?? positiveInt(liveMeta.max_tokens);
  if (out !== null) { patch.maxOutputTokens = out; hasLive = true; }

  const inMods = liveMeta.architecture?.input_modalities;
  if (Array.isArray(inMods)) {
    patch.images = inMods.includes("image");
    hasLive = true;
  } else if (typeof liveMeta.architecture?.modality === "string") {
    const inputMod = liveMeta.architecture.modality.split("->")[0];
    patch.images = /\bimage\b/i.test(inputMod);
    hasLive = true;
  }

  if (Array.isArray(liveMeta.capabilities)) {
    const caps = new Set(liveMeta.capabilities.map((c) => String(c).toLowerCase()));
    patch.tools = caps.has("tools");
    patch.images = caps.has("vision") || caps.has("image") || caps.has("images");
    patch.reasoning = caps.has("thinking") || caps.has("reasoning");
    hasLive = true;
  } else if (liveMeta.capabilities && typeof liveMeta.capabilities === "object") {
    const c = liveMeta.capabilities;
    if (typeof c.tools === "boolean") { patch.tools = c.tools; hasLive = true; }
    if (typeof (c.images ?? c.vision) === "boolean") { patch.images = c.images ?? c.vision; hasLive = true; }
    if (typeof (c.reasoning ?? c.thinking) === "boolean") { patch.reasoning = c.reasoning ?? c.thinking; hasLive = true; }
    if (typeof c.caching === "boolean") { patch.caching = c.caching; hasLive = true; }
  }

  if (typeof liveMeta.tools === "boolean") { patch.tools = liveMeta.tools; hasLive = true; }
  if (typeof (liveMeta.images ?? liveMeta.vision) === "boolean") { patch.images = liveMeta.images ?? liveMeta.vision; hasLive = true; }
  if (typeof liveMeta.reasoning === "boolean") { patch.reasoning = liveMeta.reasoning; hasLive = true; }
  if (typeof liveMeta.caching === "boolean") { patch.caching = liveMeta.caching; hasLive = true; }

  if (Array.isArray(liveMeta.supported_parameters) && liveMeta.supported_parameters.length > 0) {
    const params = new Set(liveMeta.supported_parameters);
    if (patch.tools === undefined) patch.tools = params.has("tools");
    if (patch.reasoning === undefined && (params.has("reasoning") || params.has("include_reasoning"))) patch.reasoning = true;
    hasLive = true;
  }

  return { hasLive, ...patch };
}

function matchRegistry(normalizedId) {
  for (const entry of MODEL_CAPABILITY_REGISTRY) {
    if (!entry.match.test(normalizedId)) continue;
    const resolved = {};
    for (const [k, v] of Object.entries(entry.capabilities)) {
      resolved[k] = typeof v === "function" ? v(normalizedId) : v;
    }
    return resolved;
  }
  return null;
}

// Resolve model capabilities from live metadata, known model-family registry,
// or provider defaults.
export function modelCapabilities(providerName, modelId, { provider, liveMeta } = {}) {
  const local = isLocalTarget(providerName, provider);
  const normalized = normalizeModelName(modelId || provider?.defaultModel);
  const matched = local ? null : matchRegistry(normalized);

  let base;
  if (matched) {
    base = { ...matched };
  } else if (local) {
    base = {
      ...DEFAULT_LOCAL_CAPABILITIES,
      images: LOCAL_VISION_RE.test(normalized),
      reasoning: LOCAL_REASONING_RE.test(normalized),
    };
  } else {
    const isAnthropic = providerName === "anthropic" || provider?.api === "anthropic";
    base = { ...DEFAULT_CLOUD_CAPABILITIES, ...(isAnthropic ? { images: true, caching: true } : {}) };
  }

  const configuredCtx = positiveInt(provider?.numCtx) ?? positiveInt(provider?.contextWindow);
  if (configuredCtx !== null) base.contextWindow = configuredCtx;

  const { hasLive, ...livePatch } = extractLiveCapabilities(liveMeta);
  const merged = { ...base, ...livePatch };

  const configuredOut = positiveInt(provider?.maxOutputTokens);
  if (configuredOut !== null) merged.maxOutputTokens = configuredOut;

  return {
    contextWindow: merged.contextWindow,
    maxOutputTokens: merged.maxOutputTokens ?? null,
    tools: Boolean(merged.tools),
    images: Boolean(merged.images),
    reasoning: Boolean(merged.reasoning),
    caching: Boolean(merged.caching),
    source: hasLive ? "live" : matched ? "registry" : "default",
  };
}

function formatContextWindow(tokens) {
  const n = positiveInt(tokens);
  if (!n) return "";
  if (n >= 1_000_000) {
    const mib = n / (1024 * 1024);
    if (n % 1024 === 0 && Number.isInteger(mib)) return `${mib}M ctx`;
    const m = n / 1_000_000;
    return Math.abs(n - Math.round(m) * 1_000_000) <= 50_000 ? `${Math.round(m)}M ctx` : `${Number(m.toFixed(1))}M ctx`;
  }
  if (n >= 1000) {
    return n % 1024 === 0 ? `${n / 1024}k ctx` : `${Math.round(n / 1000)}k ctx`;
  }
  return `${n} ctx`;
}

// Short readable capability summary, e.g. "200k ctx · tools · img · cache".
export function formatModelCapabilities(cap) {
  if (!cap || typeof cap !== "object") return "";
  return [
    formatContextWindow(cap.contextWindow),
    cap.tools ? "tools" : "",
    cap.images ? "img" : "",
    cap.reasoning ? "reason" : "",
    cap.caching ? "cache" : "",
  ].filter(Boolean).join(" · ");
}

// OpenAI-style listings include embeddings, speech and image models that cannot chat.
const NOT_CHAT = /embed|tts|whisper|dall-e|davinci|babbage|moderation|transcribe|audio|realtime|image|search|similarity|guard/i;
// Catalogs that declare output modalities (OpenRouter) say it directly; otherwise only the model's own
// name is judged, so a vendor prefix such as "nousresearch/" never hides a whole family.
const isChatModel = (m) => Array.isArray(m.architecture?.output_modalities)
  ? m.architecture.output_modalities.includes("text")
  : !NOT_CHAT.test(m.id.split("/").pop());

export const providerApiKey = (provider) => (provider.keyEnv ? process.env[provider.keyEnv] : undefined) || provider.apiKey;
export const providerNeedsKey = (provider) => Boolean(provider.keyEnv) && !isLocalProvider(provider) && !providerApiKey(provider);

async function getJSON(url, headers, { timeoutMs, signal, fetchImpl }) {
  const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  const res = await fetchImpl(url, { headers, signal: AbortSignal.any(signals) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function liveModels(provider, options) {
  const base = String(provider.baseURL || "").replace(/\/+$/, "");
  const key = options.apiKey || providerApiKey(provider);
  if (provider.api === "anthropic") {
    const { data = [] } = await getJSON(`${base}/v1/models?limit=100`, { "x-api-key": key, "anthropic-version": "2023-06-01" }, options);
    return data.map((m) => ({ id: m.id, hint: m.display_name || "", liveMeta: m }));
  }
  const { data = [] } = await getJSON(`${base}/models`, key ? { authorization: `Bearer ${key}` } : {}, options);
  return data.filter((m) => m.id && isChatModel(m)).map((m) => ({ id: m.id, hint: m.name && m.name !== m.id ? m.name : "", liveMeta: m }));
}

// -> { models: [{ id, hint, capabilities }], live: boolean, error? }; the default and configured models always appear.
// apiKey: a key held elsewhere (the desktop keyring). Providers with publicModels list without a key.
export async function providerModels(name, provider, { timeoutMs = 4000, signal, fetchImpl = fetch, apiKey } = {}) {
  const known = [provider.defaultModel, ...(Array.isArray(provider.models) ? provider.models : [])].filter(Boolean).map((id) => ({ id, hint: id === provider.defaultModel ? "default" : "" }));
  let models = [], error, live = false;
  try {
    if (isLocalProvider(provider)) {
      const local = await listLocalModels(name, provider, { timeoutMs, signal });
      if (!local.running) throw new Error(local.error || "not running");
      models = local.models.map((m) => ({ id: m.id, hint: describeLocalModel(m), liveMeta: m }));
    } else if (apiKey || provider.publicModels || !providerNeedsKey(provider)) {
      models = await liveModels(provider, { timeoutMs, signal, fetchImpl, apiKey });
    }
    live = models.length > 0;
  } catch (err) {
    error = err.name === "TimeoutError" ? "timeout" : err.message;
  }
  const seen = new Set(models.map((m) => m.id));
  const merged = [...known.filter((m) => !seen.has(m.id)), ...models.sort((a, b) => a.id.localeCompare(b.id))];
  const enriched = merged.map((m) => {
    const hint = m.hint || (m.id === provider.defaultModel ? "default" : "");
    return {
      id: m.id,
      hint,
      capabilities: modelCapabilities(name, m.id, { provider, liveMeta: m.liveMeta }),
    };
  });
  return { models: enriched, live, ...(error ? { error } : {}) };
}
