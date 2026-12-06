import test from "node:test";
import assert from "node:assert/strict";
import { formatModelCapabilities, modelCapabilities, providerModels, providerNeedsKey } from "../src/model-catalog.mjs";

const json = (body) => async () => ({ ok: true, json: async () => body });

test("providerModels lists chat models live and keeps the default first", async () => {
  const provider = { api: "openai", baseURL: "https://example.test/v1", keyEnv: "EXAMPLE_KEY", apiKey: "k", defaultModel: "b-chat" };
  const { models, live } = await providerModels("example", provider, { fetchImpl: json({ data: [{ id: "a-chat" }, { id: "text-embedding-3" }, { id: "b-chat" }] }) });
  assert.equal(live, true);
  assert.deepEqual(models.map((m) => m.id), ["a-chat", "b-chat"]);
  assert.equal(models.find((m) => m.id === "b-chat").hint, "default");
  assert.equal(models[0].capabilities.contextWindow, 128_000);
  assert.equal(models[0].capabilities.source, "default");
});

test("providerModels falls back to known models when the listing fails or a key is missing", async () => {
  const provider = { api: "anthropic", baseURL: "https://example.test", keyEnv: "NO_SUCH_KEY_FOR_TEST", defaultModel: "m1", models: ["m2"] };
  assert.equal(providerNeedsKey(provider), true);
  const { models, live } = await providerModels("x", provider, { fetchImpl: () => { throw new Error("must not fetch without a key"); } });
  assert.equal(live, false);
  assert.deepEqual(models.map((m) => m.id), ["m1", "m2"]);
  assert.equal(models[0].capabilities.caching, true);
  assert.equal(models[0].capabilities.images, true);
  const failing = await providerModels("x", { ...provider, apiKey: "k" }, { fetchImpl: async () => ({ ok: false, status: 401 }) });
  assert.equal(failing.error, "HTTP 401");
});


test("providerModels uses a key from elsewhere and lists public catalogs without one", async () => {
  const seen = [];
  const fetchImpl = async (url, { headers }) => { seen.push(headers.authorization || "none"); return { ok: true, json: async () => ({ data: [{ id: "vendor/model-a" }] }) }; };
  const keyed = { api: "openai", baseURL: "https://example.test/v1", keyEnv: "NO_SUCH_KEY_FOR_TEST" };
  assert.deepEqual((await providerModels("x", keyed, { fetchImpl, apiKey: "ring" })).models.map((m) => m.id), ["vendor/model-a"]);
  const open = { ...keyed, publicModels: true };
  assert.equal((await providerModels("y", open, { fetchImpl })).live, true);
  assert.deepEqual(seen, ["Bearer ring", "none"]);
});

test("providerModels keeps chat models whose vendor prefix looks like a non-chat word and attaches live OpenRouter capabilities", async () => {
  const provider = { api: "openai", baseURL: "https://example.test/v1", publicModels: true };
  const data = [
    { id: "nousresearch/hermes-4-405b", context_length: 131_072, architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "google/gemini-3-pro-image", context_length: 1_048_576, architecture: { input_modalities: ["text", "image"], output_modalities: ["image", "text"] }, top_provider: { max_completion_tokens: 32_768 } },
    { id: "vendor/embedder", architecture: { output_modalities: ["embeddings"] } },
    { id: "nousresearch/plain" },
    { id: "text-embedding-3" },
  ];
  const { models } = await providerModels("openrouter", provider, { fetchImpl: json({ data }) });
  assert.deepEqual(models.map((m) => m.id), ["google/gemini-3-pro-image", "nousresearch/hermes-4-405b", "nousresearch/plain"]);
  const gemini = models.find((m) => m.id === "google/gemini-3-pro-image");
  assert.equal(gemini.capabilities.source, "live");
  assert.equal(gemini.capabilities.contextWindow, 1_048_576);
  assert.equal(gemini.capabilities.maxOutputTokens, 32_768);
  assert.equal(gemini.capabilities.images, true);
  const hermes = models.find((m) => m.id === "nousresearch/hermes-4-405b");
  assert.equal(hermes.capabilities.source, "live");
  assert.equal(hermes.capabilities.images, false);
  const plain = models.find((m) => m.id === "nousresearch/plain");
  assert.equal(plain.capabilities.source, "default");
});

test("modelCapabilities resolves Anthropic Claude 3.5, 3.7 and 4 families", () => {
  const c35 = modelCapabilities("anthropic", "claude-3-5-sonnet-20241022");
  assert.deepEqual(c35, {
    contextWindow: 200_000, maxOutputTokens: 8_192,
    tools: true, images: true, reasoning: false, caching: true, source: "registry",
  });

  const c37 = modelCapabilities("anthropic", "claude-3-7-sonnet-20250219");
  assert.equal(c37.maxOutputTokens, 64_000);
  assert.equal(c37.reasoning, true);
  assert.equal(c37.caching, true);

  const c46 = modelCapabilities("anthropic", "claude-sonnet-4-6");
  assert.deepEqual(c46, {
    contextWindow: 200_000, maxOutputTokens: 64_000,
    tools: true, images: true, reasoning: true, caching: true, source: "registry",
  });

  const opus4 = modelCapabilities("anthropic", "claude-opus-4-20250514");
  assert.equal(opus4.maxOutputTokens, 32_000);
  assert.equal(opus4.caching, true);

  const orClaude = modelCapabilities("openrouter", "anthropic/claude-sonnet-4.6");
  assert.deepEqual(orClaude, c46);
});

test("modelCapabilities resolves OpenAI, Gemini, Kimi and reasoning families", () => {
  const gpt4o = modelCapabilities("openai", "gpt-4o-2024-11-20");
  assert.deepEqual(gpt4o, {
    contextWindow: 128_000, maxOutputTokens: 16_384,
    tools: true, images: true, reasoning: false, caching: true, source: "registry",
  });

  const gpt41 = modelCapabilities("openai", "gpt-4.1");
  assert.equal(gpt41.contextWindow, 1_047_576);
  assert.equal(gpt41.maxOutputTokens, 32_768);
  assert.equal(gpt41.images, true);

  const gpt5 = modelCapabilities("openai", "gpt-5");
  assert.equal(gpt5.contextWindow, 400_000);
  assert.equal(gpt5.reasoning, true);

  const o3 = modelCapabilities("openai", "o3");
  assert.equal(o3.contextWindow, 200_000);
  assert.equal(o3.images, true);
  assert.equal(o3.reasoning, true);

  const o3Mini = modelCapabilities("openai", "o3-mini");
  assert.equal(o3Mini.images, false);
  assert.equal(o3Mini.reasoning, true);

  const o1Mini = modelCapabilities("openai", "o1-mini");
  assert.equal(o1Mini.tools, false);
  assert.equal(o1Mini.images, false);

  const o4Mini = modelCapabilities("openai", "o4-mini");
  assert.equal(o4Mini.images, true);
  assert.equal(o4Mini.reasoning, true);

  const g2 = modelCapabilities("google", "gemini-2.0-flash");
  assert.equal(g2.contextWindow, 1_048_576);
  assert.equal(g2.reasoning, false);
  assert.equal(g2.images, true);

  const g25 = modelCapabilities("openrouter", "google/gemini-2.5-pro");
  assert.equal(g25.contextWindow, 1_048_576);
  assert.equal(g25.maxOutputTokens, 65_536);
  assert.equal(g25.reasoning, true);

  const g3 = modelCapabilities("openrouter", "google/gemini-3-flash");
  assert.equal(g3.contextWindow, 1_048_576);
  assert.equal(g3.reasoning, true);

  const kimi = modelCapabilities("kimi-code", "k3-256k");
  assert.equal(kimi.contextWindow, 262_144);
  assert.equal(kimi.reasoning, true);
  assert.equal(kimi.source, "registry");
});

test("modelCapabilities handles live OpenRouter and local Ollama/LM Studio/QVAC metadata overrides", () => {
  const orLive = modelCapabilities("openrouter", "deepseek/deepseek-r1", {
    liveMeta: {
      context_length: 163_840,
      architecture: { input_modalities: ["text"] },
      supported_parameters: ["tools", "reasoning"],
      top_provider: { max_completion_tokens: 16_384 },
    },
  });
  assert.deepEqual(orLive, {
    contextWindow: 163_840, maxOutputTokens: 16_384,
    tools: true, images: false, reasoning: true, caching: false, source: "live",
  });

  const orModality = modelCapabilities("openrouter", "custom/vision", {
    liveMeta: { context_length: 32_768, architecture: { modality: "text+image->text" } },
  });
  assert.equal(orModality.images, true);
  assert.equal(orModality.source, "live");

  const ollamaDefault = modelCapabilities("ollama", "qwen3:8b");
  assert.deepEqual(ollamaDefault, {
    contextWindow: 8_192, maxOutputTokens: null,
    tools: true, images: false, reasoning: true, caching: false, source: "default",
  });

  const ollamaVision = modelCapabilities("ollama", "llava:13b");
  assert.equal(ollamaVision.images, true);
  assert.equal(ollamaVision.source, "default");

  const ollamaLive = modelCapabilities("ollama", "qwen3:8b", {
    provider: { maxOutputTokens: 4096 },
    liveMeta: { num_ctx: 16_384 },
  });
  assert.deepEqual(ollamaLive, {
    contextWindow: 16_384, maxOutputTokens: 4096,
    tools: true, images: false, reasoning: true, caching: false, source: "live",
  });

  const ollamaShow = modelCapabilities("ollama", "custom:latest", {
    liveMeta: {
      parameters: "temperature 0.6\nnum_ctx 32768",
      capabilities: ["completion", "tools", "vision", "thinking"],
    },
  });
  assert.deepEqual(ollamaShow, {
    contextWindow: 32_768, maxOutputTokens: null,
    tools: true, images: true, reasoning: true, caching: false, source: "live",
  });

  const lmstudioLive = modelCapabilities("lmstudio", "local-gguf", {
    liveMeta: { loaded_context_length: 24_576, max_tokens: 4096 },
  });
  assert.equal(lmstudioLive.contextWindow, 24_576);
  assert.equal(lmstudioLive.maxOutputTokens, 4096);
  assert.equal(lmstudioLive.source, "live");

  const qvacConfigured = modelCapabilities("qvac", "bitcode-local", {
    provider: { api: "openai", baseURL: "http://127.0.0.1:11435/v1", local: true, numCtx: 16_384, maxOutputTokens: 2048 },
  });
  assert.equal(qvacConfigured.contextWindow, 16_384);
  assert.equal(qvacConfigured.maxOutputTokens, 2048);
  assert.equal(qvacConfigured.source, "default");
});

test("formatModelCapabilities formats compact capability summaries", () => {
  assert.equal(
    formatModelCapabilities(modelCapabilities("anthropic", "claude-3-5-sonnet-20241022")),
    "200k ctx · tools · img · cache",
  );
  assert.equal(
    formatModelCapabilities(modelCapabilities("anthropic", "claude-sonnet-4-6")),
    "200k ctx · tools · img · reason · cache",
  );
  assert.equal(
    formatModelCapabilities(modelCapabilities("google", "gemini-2.5-pro")),
    "1M ctx · tools · img · reason · cache",
  );
  assert.equal(
    formatModelCapabilities(modelCapabilities("openai", "gpt-4.1")),
    "1M ctx · tools · img · cache",
  );
  assert.equal(
    formatModelCapabilities(modelCapabilities("ollama", "qwen3:8b")),
    "8k ctx · tools · reason",
  );
  assert.equal(formatModelCapabilities(null), "");
});
