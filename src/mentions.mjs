// "@path" file references: expanded when the message is submitted (not a
// live autocomplete-as-you-type editor — bitcode's REPL is a plain
// node:readline interface, and building a custom character-by-character
// input component just for this would be a lot of code for little payoff).
// A token like "@src/foo.js" in a typed message gets the file's content
// appended after the message, so the model sees both the mention and the
// content. Unmatched "@something" tokens (not a real path) are silently
// left alone, same as how a plain "@" in prose shouldn't break anything.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { projectRoot, relativeProjectPath, resolveWorkspacePath } from "./project.mjs";

const MAX_MENTION_CHARS = 20_000;
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_TEXT_CHARS = 80_000;
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES = 4;

const DENIED_DIRS = new Set([".bitcode", ".aws", ".ssh", ".gnupg"]);

function isDeniedMentionPath(relPath) {
  const parts = String(relPath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((seg) => DENIED_DIRS.has(seg) || seg === ".env")) return true;
  const base = parts[parts.length - 1];
  return Boolean(base?.startsWith(".env.") && !/^\.env\.(example|sample|template)$/i.test(base));
}

export const IMAGE_MEDIA_TYPES = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
});

const MENTION_RE = /@(\S+)/g;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function readTextSafe(abs) {
  let buf;
  try {
    buf = readFileSync(abs);
  } catch {
    return null;
  }
  if (buf.includes(0)) return null;
  try {
    return utf8Decoder.decode(buf);
  } catch {
    return null;
  }
}

function expand(text, cwd = process.cwd(), { includeImages = false, maxImageBytes = DEFAULT_MAX_IMAGE_BYTES, maxImages = DEFAULT_MAX_IMAGES } = {}) {
  const input = typeof text === "string" ? text : String(text ?? "");
  if (includeImages && (!Number.isFinite(maxImageBytes) || maxImageBytes <= 0)) {
    throw new TypeError("maxImageBytes must be a positive number");
  }
  if (includeImages && (!Number.isInteger(maxImages) || maxImages <= 0)) {
    throw new TypeError("maxImages must be a positive integer");
  }

  const seen = new Set();
  let blocks = "";
  const images = [];
  let root = null;

  for (const m of input.matchAll(MENTION_RE)) {
    const rel = m[1].replace(/[.,;:!?)]+$/, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);

    if (isDeniedMentionPath(rel)) continue;
    let abs;
    try {
      if (!root) root = projectRoot(cwd);
      abs = resolveWorkspacePath(root, rel);
      if (isDeniedMentionPath(relativeProjectPath(root, abs))) continue;
    } catch {
      continue;
    }
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const mediaType = IMAGE_MEDIA_TYPES[path.extname(abs).toLowerCase()];
    if (mediaType) {
      if (!includeImages) continue;
      if (stat.size > maxImageBytes) {
        throw new Error(`image "@${rel}" exceeds maximum size of ${maxImageBytes} bytes (${stat.size} bytes)`);
      }
      if (images.length >= maxImages) {
        throw new Error(`too many images in message (max ${maxImages})`);
      }
      let buf;
      try {
        buf = readFileSync(abs);
      } catch {
        continue;
      }
      images.push({
        path: abs,
        relPath: rel,
        mediaType,
        dataBase64: buf.toString("base64"),
        bytes: buf.length,
      });
      continue;
    }

    if (stat.size > MAX_TEXT_FILE_BYTES || blocks.length > MAX_TOTAL_TEXT_CHARS) continue;
    let content = readTextSafe(abs);
    if (content == null) continue;
    if (content.length > MAX_MENTION_CHARS) {
      content = content.slice(0, MAX_MENTION_CHARS) + `\n…[truncated ${content.length - MAX_MENTION_CHARS} chars]`;
    }
    blocks += `\n\n--- @${rel} ---\n${content}`;
  }

  return { text: blocks ? input + blocks : input, images };
}

export function expandMentions(text, cwd = process.cwd()) {
  return expand(text, cwd, { includeImages: false }).text;
}

export function expandMentionsWithMedia(text, cwd = process.cwd(), { maxImageBytes = DEFAULT_MAX_IMAGE_BYTES, maxImages = DEFAULT_MAX_IMAGES } = {}) {
  return expand(text, cwd, { includeImages: true, maxImageBytes, maxImages });
}

export function buildUserContent(text, images = []) {
  const str = typeof text === "string" ? text : String(text ?? "");
  if (!Array.isArray(images) || images.length === 0) return str;
  const parts = [];
  if (str.length > 0) parts.push({ type: "text", text: str });
  for (const img of images) {
    if (!img || typeof img.mediaType !== "string" || typeof img.dataBase64 !== "string" || !img.dataBase64) {
      throw new Error("invalid image attachment: expected mediaType and dataBase64");
    }
    parts.push({ type: "image", mediaType: img.mediaType, dataBase64: img.dataBase64 });
  }
  return parts.length > 0 ? parts : str;
}
