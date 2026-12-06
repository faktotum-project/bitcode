// System clipboard for the full-screen UI. Mouse capture hides the terminal's own
// copy/paste menu, so the app copies and pastes itself: wl-clipboard on Wayland,
// xclip or xsel on X11, and OSC 52 so copying also works over SSH.
import { spawnSync } from "node:child_process";

const has = (command) => spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" }).status === 0;

function tools(env, primary) {
  const list = [];
  if (env.WAYLAND_DISPLAY) list.push({ read: ["wl-paste", ["--no-newline", ...(primary ? ["--primary"] : [])]], write: ["wl-copy", primary ? ["--primary"] : []] });
  if (env.DISPLAY) {
    const selection = primary ? "primary" : "clipboard";
    list.push({ read: ["xclip", ["-selection", selection, "-o"]], write: ["xclip", ["-selection", selection, "-i"]] });
    list.push({ read: ["xsel", [primary ? "-p" : "-b", "-o"]], write: ["xsel", [primary ? "-p" : "-b", "-i"]] });
  }
  if (process.platform === "darwin") list.push({ read: ["pbpaste", []], write: ["pbcopy", []] });
  return list.filter((t) => has(t.read[0]));
}

// -> clipboard text, or null when no clipboard tool is available.
export function readClipboard({ env = process.env, primary = false } = {}) {
  for (const tool of tools(env, primary)) {
    const result = spawnSync(tool.read[0], tool.read[1], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    if (result.status === 0) return result.stdout;
  }
  return null;
}

const MAX_CLIPBOARD_IMAGE_BYTES = 5 * 1024 * 1024;

function imageTools(env, platform, hasCommand) {
  const list = [];
  if (env.WAYLAND_DISPLAY) list.push(["wl-paste", ["--type", "image/png"]]);
  if (env.DISPLAY) list.push(["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]);
  if (platform === "darwin") list.push(["pngpaste", ["-"]]);
  return list.filter(([cmd]) => hasCommand(cmd));
}

// -> { mediaType: "image/png", dataBase64, bytes } or null when unavailable or no image is on clipboard.
export function readClipboardImage({
  env = process.env,
  platform = process.platform,
  spawn = spawnSync,
  hasCommand = (command) => spawn("sh", ["-c", `command -v ${command}`], { stdio: "ignore" }).status === 0,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
} = {}) {
  for (const [cmd, args] of imageTools(env, platform, hasCommand)) {
    let result;
    try {
      result = spawn(cmd, args, { encoding: null, timeout: 2000, maxBuffer: maxBytes + 1024, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue;
    }
    if (!result || result.error || result.status !== 0 || !result.stdout) continue;
    const buf = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
    if (!buf.length || buf.length > maxBytes) continue;
    return { mediaType: "image/png", dataBase64: buf.toString("base64"), bytes: buf.length };
  }
  return null;
}

// Copies through OSC 52 (terminal) and the first working system tool. -> true if a tool accepted it.
export function writeClipboard(text, { env = process.env, write = (s) => process.stdout.write(s) } = {}) {
  write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
  for (const tool of tools(env, false)) {
    // xclip and xsel stay alive to serve the selection, so they must not hold our stdio.
    const result = spawnSync(tool.write[0], tool.write[1], { input: text, timeout: 2000, stdio: ["pipe", "ignore", "ignore"] });
    if (result.status === 0 || result.error?.code === "ETIMEDOUT") return true;
  }
  return false;
}
