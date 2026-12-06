import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import {
  expandMentions,
  expandMentionsWithMedia,
  buildUserContent,
  DEFAULT_MAX_IMAGE_BYTES,
} from "../src/mentions.mjs";
import { readClipboardImage } from "../src/tui/clipboard.mjs";
import { webSearchTool } from "../src/workspace-tools.mjs";
import { buildTools, registerTool, unregisterTool } from "../src/tools.mjs";
import { toolEffect, isReadOnlyTool } from "../src/tool-effects.mjs";
import { isMutating } from "../src/runtime.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "bc-media-ws-"));
}

test("expandMentions stays backward compatible and skips images and binaries", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(path.join(dir, "note.txt"), "hello world\n");
    writeFileSync(path.join(dir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(path.join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const out = expandMentions("check @note.txt and @shot.png and @blob.bin", dir);
    assert.equal(typeof out, "string");
    assert.match(out, /--- @note\.txt ---\nhello world/);
    assert.doesNotMatch(out, /@shot\.png ---/);
    assert.doesNotMatch(out, /@blob\.bin ---/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expandMentionsWithMedia extracts PNG/JPEG/WebP/GIF, handles mixed mentions, and skips non-image binaries", () => {
  const dir = makeTempDir();
  try {
    mkdirSync(path.join(dir, "assets"), { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const webpBytes = Buffer.from("RIFF\x00\x00\x00\x00WEBP");
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00");

    writeFileSync(path.join(dir, "assets/screen.png"), pngBytes);
    writeFileSync(path.join(dir, "photo.JPEG"), jpgBytes);
    writeFileSync(path.join(dir, "banner.webp"), webpBytes);
    writeFileSync(path.join(dir, "anim.gif"), gifBytes);
    writeFileSync(path.join(dir, "context.md"), "# Spec\nDetails here.\n");
    writeFileSync(path.join(dir, "raw.bin"), Buffer.from([0xde, 0xad, 0x00, 0xbe, 0xef]));
    writeFileSync(path.join(dir, "badutf8.dat"), Buffer.from([0xff, 0xfe, 0xfa, 0xfb]));

    const res = expandMentionsWithMedia(
      "Review @context.md, @assets/screen.png, @assets/screen.png, @photo.JPEG! @banner.webp @anim.gif @raw.bin @badutf8.dat @missing.png",
      dir,
    );

    assert.match(res.text, /--- @context\.md ---\n# Spec/);
    assert.doesNotMatch(res.text, /@raw\.bin ---/);
    assert.doesNotMatch(res.text, /@badutf8\.dat ---/);
    assert.doesNotMatch(res.text, /@assets\/screen\.png ---/);
    assert.equal(res.images.length, 4);

    assert.deepEqual(
      res.images.map((i) => ({ relPath: i.relPath, mediaType: i.mediaType, bytes: i.bytes })),
      [
        { relPath: "assets/screen.png", mediaType: "image/png", bytes: pngBytes.length },
        { relPath: "photo.JPEG", mediaType: "image/jpeg", bytes: jpgBytes.length },
        { relPath: "banner.webp", mediaType: "image/webp", bytes: webpBytes.length },
        { relPath: "anim.gif", mediaType: "image/gif", bytes: gifBytes.length },
      ],
    );
    assert.equal(res.images[0].path, path.join(dir, "assets/screen.png"));
    assert.equal(res.images[0].dataBase64, pngBytes.toString("base64"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expandMentionsWithMedia enforces maxImageBytes and maxImages limits", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(path.join(dir, "big.png"), Buffer.alloc(1024, 1));
    assert.equal(DEFAULT_MAX_IMAGE_BYTES, 5 * 1024 * 1024);
    assert.throws(
      () => expandMentionsWithMedia("see @big.png", dir, { maxImageBytes: 512 }),
      /exceeds maximum size/,
    );

    for (let i = 1; i <= 5; i++) {
      writeFileSync(path.join(dir, `img${i}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, i]));
    }
    assert.throws(
      () => expandMentionsWithMedia("@img1.png @img2.png @img3.png @img4.png @img5.png", dir),
      /too many images/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildUserContent returns plain text or multimodal content blocks", () => {
  assert.equal(buildUserContent("hello world"), "hello world");
  assert.equal(buildUserContent("hello world", []), "hello world");

  const blocks = buildUserContent("check @shot.png", [
    { mediaType: "image/png", dataBase64: "AQID" },
  ]);
  assert.deepEqual(blocks, [
    { type: "text", text: "check @shot.png" },
    { type: "image", mediaType: "image/png", dataBase64: "AQID" },
  ]);

  assert.deepEqual(buildUserContent("", [{ mediaType: "image/webp", dataBase64: "BAUG" }]), [
    { type: "image", mediaType: "image/webp", dataBase64: "BAUG" },
  ]);
  assert.throws(() => buildUserContent("hi", [{ mediaType: "image/png" }]), /invalid image attachment/);
});

test("readClipboardImage supports Wayland, X11, macOS and returns null when unavailable", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);

  const wayland = readClipboardImage({
    env: { WAYLAND_DISPLAY: "wayland-0" },
    platform: "linux",
    hasCommand: (cmd) => cmd === "wl-paste",
    spawn: (cmd, args) => {
      assert.equal(cmd, "wl-paste");
      assert.deepEqual(args, ["--type", "image/png"]);
      return { status: 0, stdout: png };
    },
  });
  assert.deepEqual(wayland, { mediaType: "image/png", dataBase64: png.toString("base64"), bytes: png.length });

  const x11 = readClipboardImage({
    env: { DISPLAY: ":0" },
    platform: "linux",
    hasCommand: (cmd) => cmd === "xclip",
    spawn: (cmd, args) => {
      assert.equal(cmd, "xclip");
      assert.deepEqual(args, ["-selection", "clipboard", "-t", "image/png", "-o"]);
      return { status: 0, stdout: png };
    },
  });
  assert.deepEqual(x11, { mediaType: "image/png", dataBase64: png.toString("base64"), bytes: png.length });

  const mac = readClipboardImage({
    env: {},
    platform: "darwin",
    hasCommand: (cmd) => cmd === "pngpaste",
    spawn: (cmd, args) => {
      assert.equal(cmd, "pngpaste");
      assert.deepEqual(args, ["-"]);
      return { status: 0, stdout: png };
    },
  });
  assert.deepEqual(mac, { mediaType: "image/png", dataBase64: png.toString("base64"), bytes: png.length });

  assert.equal(readClipboardImage({ env: {}, platform: "linux", hasCommand: () => false }), null);
  assert.equal(
    readClipboardImage({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      platform: "linux",
      hasCommand: () => true,
      spawn: () => ({ status: 1, stdout: Buffer.alloc(0) }),
    }),
    null,
  );
  assert.equal(
    readClipboardImage({
      env: { WAYLAND_DISPLAY: "wayland-0" },
      platform: "linux",
      hasCommand: () => true,
      spawn: () => ({ status: 0, stdout: Buffer.alloc(100) }),
      maxBytes: 32,
    }),
    null,
  );
});

test("webSearchTool declares read effect and parses DuckDuckGo HTML with unwrapping and redaction", async () => {
  const calls = [];
  const fakeHtml = `
    <html><body>
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbitcoin.org%2Fen%2F&amp;rut=1"><b>Bitcoin</b> &amp; Docs</a>
        <a class="result__snippet" href="#">Open source P2P money with secret sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://user:pass123@example.com/guide">Guide</a>
        <div class="result__snippet">Read more <span>details</span> here.</div>
      </div>
      <div class="result">
        <a class="result__a" href="javascript:alert(1)">Bad link</a>
        <div class="result__snippet">Should be skipped.</div>
      </div>
    </body></html>
  `;
  const tool = webSearchTool({
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(fakeHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });

  assert.equal(tool.name, "web_search");
  assert.equal(toolEffect(tool), "read");
  assert.equal(isReadOnlyTool(tool), true);
  assert.equal(isMutating(tool), false);

  const output = await tool.run({ query: "bitcoin docs", limit: 5 });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/html\.duckduckgo\.com\/html\/\?q=bitcoin\+docs$/);
  assert.match(output, /1\. Bitcoin & Docs/);
  assert.match(output, /URL: https:\/\/bitcoin\.org\/en\//);
  assert.match(output, /\[redacted credential\]/);
  assert.doesNotMatch(output, /sk-ant-api03/);
  assert.doesNotMatch(output, /pass123/);
  assert.match(output, /https:\/\/\[redacted\]@example\.com\/guide/);
  assert.doesNotMatch(output, /javascript:alert/);
});

test("webSearchTool supports instant-answer fallback, custom searchUrl JSON, and truncation", async () => {
  const urls = [];
  const tool = webSearchTool({
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes("html.duckduckgo.com")) {
        return new Response("<html><body>No hits</body></html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response(
        JSON.stringify({
          Heading: "Taproot",
          AbstractURL: "https://bitcoinops.org/en/topics/taproot/",
          AbstractText: "Taproot activates BIP341.",
          RelatedTopics: [{ Text: "Schnorr signatures overview", FirstURL: "https://bitcoinops.org/en/topics/schnorr-signatures/" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const fallbackOut = await tool.run({ query: "taproot" });
  assert.equal(urls.length, 2);
  assert.match(fallbackOut, /1\. Taproot/);
  assert.match(fallbackOut, /https:\/\/bitcoinops\.org\/en\/topics\/taproot\//);
  assert.match(fallbackOut, /2\. Schnorr signatures overview/);

  const customTool = webSearchTool({
    searchUrl: "https://search.internal/api?format=json&q={query}",
    fetchImpl: async (url) => {
      assert.equal(url, "https://search.internal/api?format=json&q=rgb%20protocol");
      return new Response(
        JSON.stringify({
          results: [
            { title: "RGB Protocol", url: "https://rgb.tech/", content: "Client-side validation ".repeat(40) },
            { title: "Second", url: "https://example.org/2", content: "Second snippet" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const customOut = await customTool.run({ query: "rgb protocol", limit: 1, max_chars: 180 });
  assert.match(customOut, /Results: 1/);
  assert.doesNotMatch(customOut, /Second/);
  assert.match(customOut, /\[truncated \d+ characters/);
});

test("webSearchTool handles HTTP errors, timeouts, and disabled state", async () => {
  const errTool = webSearchTool({
    searchUrl: "https://search.example/search",
    fetchImpl: async () => new Response("fail", { status: 503 }),
  });
  await assert.rejects(errTool.run({ query: "test" }), /HTTP 503/);

  const timeoutTool = webSearchTool({
    timeoutMs: 15,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason || new DOMException("Timed out", "TimeoutError")));
      }),
  });
  await assert.rejects(timeoutTool.run({ query: "slow" }), /Timeout|aborted/i);

  const disabledTool = webSearchTool({ enabled: false });
  await assert.rejects(disabledTool.run({ query: "test" }), /disabled/);

  const badUrlTool = webSearchTool({ searchUrl: "file:///etc/passwd" });
  await assert.rejects(badUrlTool.run({ query: "test" }), /HTTP\(S\) URL/);
});

test("buildTools omits web_search by default and strictly excludes it in finance and localOnly modes", () => {
  const hasWebSearch = (tools) => tools.some((t) => t.name === "web_search");

  assert.equal(hasWebSearch(buildTools({}, {})), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true } }, {})), true);
  assert.equal(hasWebSearch(buildTools({}, { webSearch: true })), true);

  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true } }, { finance: true })), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true }, finance: true }, {})), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true } }, { localOnly: true })), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true }, localOnly: true }, {})), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true } }, { webSearch: true, finance: true })), false);
  assert.equal(hasWebSearch(buildTools({ webSearch: { enabled: true } }, { webSearch: true, localOnly: true })), false);

  registerTool({ name: "web_search", mutating: false, effect: "read", run: async () => "plugin" });
  try {
    assert.equal(hasWebSearch(buildTools({}, { finance: true })), false);
    assert.equal(hasWebSearch(buildTools({}, { localOnly: true })), false);
  } finally {
    unregisterTool("web_search");
  }
});
