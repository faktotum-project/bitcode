import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { pickModel } from "../src/cli-pickers.mjs";

test("pickModel walks provider then model, and Esc on models returns to providers", async () => {
  const config = { providers: { mock: { api: "openai", baseURL: "http://127.0.0.1:9/v1", keyEnv: null, apiKey: "k", defaultModel: "one", models: ["two"] } } };
  const answers = [{ value: "mock" }, null, { value: "mock" }, "pick-two"];
  const titles = [];
  const ui = {
    toast() {},
    ask: async () => "",
    async select({ title, items }) {
      titles.push(title);
      const next = answers.shift();
      if (next !== "pick-two") return next;
      const list = await items;
      return list.find((i) => i.value === "two");
    },
  };
  const spec = await pickModel({ ui, config, activeSpec: "mock/one", lang: "en" });
  assert.equal(spec, "mock/two");
  assert.deepEqual(titles, ["Model · provider", "mock · model", "Model · provider", "mock · model"]);
});

test("pickModel attaches compact capability tags to model hints", async () => {
  const config = {
    providers: {
      anthropic: {
        api: "anthropic",
        baseURL: "http://127.0.0.1:9",
        keyEnv: null,
        apiKey: "k",
        defaultModel: "claude-sonnet-4-6",
        models: ["claude-3-5-sonnet-20241022"],
      },
    },
  };
  let seenItems = [];
  const ui = {
    toast() {},
    ask: async () => "",
    async select({ items }) {
      const list = await items;
      if (list.some((i) => i.value === "anthropic")) return list.find((i) => i.value === "anthropic");
      seenItems = list;
      return list.find((i) => i.value === "claude-3-5-sonnet-20241022");
    },
  };
  const spec = await pickModel({ ui, config, activeSpec: "anthropic/claude-sonnet-4-6", lang: "en" });
  assert.equal(spec, "anthropic/claude-3-5-sonnet-20241022");
  const def = seenItems.find((i) => i.value === "claude-sonnet-4-6");
  const c35 = seenItems.find((i) => i.value === "claude-3-5-sonnet-20241022");
  assert.equal(def.hint, "default · 200k ctx · tools · img · reason · cache");
  assert.equal(c35.hint, "200k ctx · tools · img · cache");
  assert.equal(c35.capabilities.contextWindow, 200_000);
});

test("pickModel marks hardware-recommended local models in hints", async (t) => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/tags") {
      return res.end(JSON.stringify({ models: [{ name: "qwen3:8b" }, { name: "llama3.2:3b" }] }));
    }
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config = {
    providers: {
      ollama: {
        api: "openai",
        local: true,
        discovery: "ollama",
        baseURL: `http://127.0.0.1:${server.address().port}/v1`,
      },
    },
  };
  let seenItems = [];
  const ui = {
    toast() {},
    ask: async () => "",
    async select({ items }) {
      const list = await items;
      if (list.some((i) => i.value === "ollama")) return list.find((i) => i.value === "ollama");
      seenItems = list;
      return list.find((i) => i.value === "qwen3:8b");
    },
  };
  const spec = await pickModel({ ui, config, activeSpec: "ollama/llama3.2:3b", lang: "en", hardware: { ramGb: 16, vramGb: 8 } });
  assert.equal(spec, "ollama/qwen3:8b");
  const recommendedItem = seenItems.find((i) => i.value === "qwen3:8b");
  const otherItem = seenItems.find((i) => i.value === "llama3.2:3b");
  assert.match(recommendedItem.hint, /recommended for this hardware/);
  assert.equal(recommendedItem.recommended, true);
  assert.doesNotMatch(otherItem.hint, /recommended for this hardware/);
});
