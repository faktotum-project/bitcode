import { randomUUID } from "node:crypto";
import { runAgent } from "../agent.mjs";
import { diffLine, headerLine, legacyHeader, WORDMARK } from "../cli-brand.mjs";
import { createLiveLine } from "../cli-live.mjs";
import { emit } from "../hooks.mjs";
import { isMutating } from "../runtime.mjs";
import { createEventBus } from "../runtime/events.mjs";
import { runSat } from "../sat-runtime.mjs";
import { satLang } from "../sat-states.mjs";
import { loadSats } from "../sats.mjs";
import { detectCaps } from "../term-caps.mjs";
import * as t from "../theme.mjs";

// The full-screen UI while it owns the terminal; null in the line REPL and one-shot mode.
let screenUi = null;
// Abort controller of the run in progress, so the full-screen UI can interrupt it.
let activeAbort = null;

export function getScreenUi() {
  return screenUi;
}

export function setScreenUi(ui) {
  screenUi = ui;
}

export function abortActive() {
  activeAbort?.();
}

export function out(s = "") {
  if (screenUi) return screenUi.note(s);
  process.stdout.write(s + "\n");
}

export function printData(value, opts = {}) {
  out(JSON.stringify(value, null, opts.json ? 0 : 2));
}

export function redact(value, key = "") {
  if (/key|token|secret|password|macaroon|mnemonic/i.test(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

function clip(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function previewArgs(tc) {
  const a = tc.args || {};
  if (tc.name === "bash") return clip(a.command || "", 100);
  if (a.path) return clip(a.path, 100);
  return clip(JSON.stringify(a), 80);
}

// The change a mutating tool call asks for, as plain diff lines (no colour).
export function toolDiff(tc) {
  const a = tc.args || {};
  if (tc.name === "patch") {
    return String(a.diff || "")
      .split("\n")
      .filter((l) => /^[+-@]/.test(l) && !/^(\+\+\+|---) /.test(l))
      .join("\n");
  }
  if (tc.name === "edit_file") {
    const edits = a.edits || [{ old_string: a.old_string, new_string: a.new_string }];
    return edits
      .map((e) => [
        ...String(e.old_string ?? "").split("\n").map((l) => "-" + l),
        ...String(e.new_string ?? "").split("\n").map((l) => "+" + l),
      ].join("\n"))
      .join("\n@@\n");
  }
  if (tc.name === "write_file") {
    return String(a.content ?? "")
      .split("\n")
      .map((l) => "+" + l)
      .join("\n");
  }
  return "";
}

function diffStat(diff) {
  const lines = diff.split("\n");
  const added = lines.filter((l) => l.startsWith("+")).length;
  const removed = lines.filter((l) => l.startsWith("-")).length;
  return [{ kind: "add", text: `+${added}` }, { kind: "del", text: ` -${removed}` }];
}

const OUTPUT_TOOLS = new Set(["bash", "exec_command", "write_stdin"]);

// Tool activity for the full-screen UI: one line per call, coloured by the Sat that owns the role.
function screenHooks({ approve, askUser, onCheckpoint, onMutation }) {
  return {
    onDelta: (piece) => screenUi.assistantDelta(piece),
    onAssistantEnd: (text) => { screenUi.assistantEnd(); emit("modelResponse", { text }); },
    onToolStart: (tc) => { screenUi.toolStart(tc.id, { name: tc.name, preview: previewArgs(tc) }); emit("toolStart", { tc }); },
    onToolEnd: async (tc, result, metadata) => {
      const denied = metadata?.outcome === "denied";
      const failed = String(result).startsWith("ERROR");
      const status = denied ? "denied" : failed ? "error" : "ok";
      const diff = status === "ok" && isMutating({ name: tc.name }) ? toolDiff(tc) : "";
      screenUi.toolEnd(tc.id, { status, result: String(result), output: OUTPUT_TOOLS.has(tc.name) ? String(result) : "", diff, stat: diff ? diffStat(diff) : null });
      emit("toolEnd", { tc, result });
    },
    approve,
    askUser,
    onCheckpoint,
    onMutation,
    onFallback: (from, to, err) => screenUi.toast(`fallback: ${from.spec || from.model} → ${to.spec || to.model} (${err.message})`, "error", 6000),
  };
}

// Fresh per user turn so the "Reasoning" header prints once per turn.
export function buildHooks({ approve, askUser, onCheckpoint, checkpoint, onMutation } = {}) {
  if (screenUi) return screenHooks({ approve, askUser, onCheckpoint, onMutation });
  let reasoningOpen = false;
  return {
    onDelta: (piece) => process.stdout.write(piece),
    onAssistantEnd: (text) => {
      if (text) out("");
      emit("modelResponse", { text });
    },
    onToolStart: (tc) => {
      if (!reasoningOpen) {
        out(t.label("Reasoning"));
        reasoningOpen = true;
      }
      const st = t.stageForTool(tc.name);
      out("  " + t.pill(st.hex, st.name) + "  " + t.faint(previewArgs(tc)));
      emit("toolStart", { tc });
    },
    onToolEnd: async (tc, result, metadata) => {
      const isErr = result.startsWith("ERROR");
      const mark = metadata?.outcome === "denied" ? t.danger("⊘ Denied") : isErr ? t.danger("✗") : t.ok("✓");
      const lines = result.split("\n");
      out("    " + mark + " " + t.body(clip(lines[0] ?? "", 100)));
      for (const l of lines.slice(1, 5)) out("      " + t.faint(clip(l, 100)));
      if (lines.length > 5) out("      " + t.faint("…"));
      emit("toolEnd", { tc, result });
      if (checkpoint?.active && isMutating({ name: tc.name })) {
        const diff = checkpoint.diff();
        if (diff && diff !== "[no changes]") out(t.faint(clip(diff, 4000)));
      }
    },
    approve,
    askUser,
    onCheckpoint,
    onMutation,
    onFallback: (from, to, err) => out(t.faint(`provider fallback: ${from.spec || from.model} → ${to.spec || to.model} (${err.message})`)),
  };
}

function rawPreview(tc) {
  const p = tc.args?.path || "file";
  if (tc.name === "patch") {
    return t.faint(`--- ${p}\n`) + String(tc.args?.diff || "").split("\n").filter((x) => /^[+-]/.test(x)).map((x) => (x.startsWith("+") ? t.ok(x) : t.danger(x))).join("\n");
  }
  if (tc.name === "edit_file") {
    const edits = tc.args?.edits || [{ old_string: tc.args?.old_string, new_string: tc.args?.new_string }];
    return t.faint(`--- ${p}\n+++ ${p}`) + "\n" + edits.map((e) => `${t.danger("-" + (e.old_string || ""))}\n${t.ok("+" + (e.new_string || ""))}`).join("\n");
  }
  return `${t.faint(`--- ${p}\n+++ ${p}`)}\n${t.ok("+" + String(tc.args?.content || ""))}`;
}

export function previewMutation(tc) {
  const caps = detectCaps();
  if (caps.level !== "text") {
    return rawPreview(tc).split("\n").map((l) => diffLine(l.replace(/\x1b\[[0-9;]*m/g, ""), caps)).join("\n");
  }
  return rawPreview(tc);
}

export function printTurnSummary(files = []) {
  if (screenUi) return screenUi.turnFiles(files);
  if (!files.length) return;
  out(t.label("Turn summary"));
  for (const file of files) out(`  ${file.path}  ${t.ok("+" + file.added)} ${t.danger("-" + file.removed)}`);
}

export async function withInterrupt(work) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("cancelled by user"));
  const outer = activeAbort;
  activeAbort = abort;
  process.on("SIGINT", abort);
  try {
    return await work(controller.signal);
  } finally {
    process.removeListener("SIGINT", abort);
    activeAbort = outer;
  }
}

export function runWithInterrupt(options) {
  return withInterrupt(async (signal) => {
    if (options.onSatEvent) {
      return options.context?.satId
        ? runSat({ ...options, signal, satId: options.context.satId, persistence: options.context.satPersistence !== false })
        : runAgent({ ...options, signal });
    }
    if (screenUi) return runOnScreen(options, signal);
    const satId = options.context?.satId || null;
    const bus = options.context?.bus || createEventBus();
    const runId = options.context?.runId || randomUUID();
    const provider = options.target?.provider || {};
    const live = createLiveLine({
      caps: detectCaps(),
      registry: loadSats(),
      lang: satLang(),
      subject: { satId, runId, providerName: options.target?.providerName, baseURL: provider.baseURL, model: options.target?.model },
    });
    const hooks = {
      ...options.hooks,
      onDelta: (p) => { live.hooks.onDelta(p); options.hooks?.onDelta?.(p); },
      onUsage: (u) => { live.hooks.onUsage(u); options.hooks?.onUsage?.(u); },
    };
    const unsubscribe = bus.subscribe((event) => {
      if (event.runId === runId || event.parentRunId === runId) live.onEvent(event);
    });
    const context = { ...options.context, bus, runId };
    let outcome = "error";
    try {
      const result = await (satId
        ? runSat({ ...options, hooks, context, signal, satId, persistence: options.context.satPersistence !== false })
        : runAgent({ ...options, hooks, context, signal }));
      outcome = signal.aborted ? "cancelled" : "ok";
      return result;
    } catch (error) {
      outcome = signal.aborted ? "cancelled" : "error";
      throw error;
    } finally {
      unsubscribe();
      live.stop(outcome);
    }
  });
}

// Full-screen counterpart of the live line: the UI shows progress from bus events.
async function runOnScreen(options, signal) {
  const satId = options.context?.satId || null;
  const bus = options.context?.bus || createEventBus();
  const runId = options.context?.runId || randomUUID();
  const unsubscribe = bus.subscribe((event) => {
    if (event.runId === runId || event.parentRunId === runId) screenUi.busEvent(event);
  });
  const context = { ...options.context, bus, runId };
  let outcome = "error";
  screenUi.runStart({ sat: satId });
  try {
    const result = await (satId
      ? runSat({ ...options, context, signal, satId, persistence: options.context.satPersistence !== false })
      : runAgent({ ...options, context, signal }));
    outcome = signal.aborted ? "cancelled" : "ok";
    return result;
  } catch (error) {
    // The turn line already says "interrupted"; a provider's abort error would only repeat it in red.
    if (signal.aborted) { outcome = "cancelled"; return undefined; }
    throw error;
  } finally {
    unsubscribe();
    screenUi.runEnd({ outcome, model: options.target?.spec, sat: satId });
  }
}

// Banner: one line. On a capable terminal the wordmark types itself in (the "b" in orange), otherwise it is simply printed.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function banner(modelSpec, network, { animate }) {
  const caps = detectCaps();
  if (caps.level === "text") return out(legacyHeader(modelSpec, network));
  if (animate && caps.level === "full" && !process.env.BITCODE_NO_INTRO) {
    const show = process.stdout.write.bind(process.stdout);
    const restore = () => show("\x1b[?25h");
    process.once("exit", restore);
    try {
      show("\x1b[?25l");
      for (let n = 1; n < WORDMARK.length; n++) {
        show("\r" + headerLine(modelSpec, network, caps, n) + "\x1b[K");
        await sleep(70);
      }
    } finally {
      restore();
      process.removeListener("exit", restore);
    }
    show("\r");
  }
  out(headerLine(modelSpec, network, caps));
}
