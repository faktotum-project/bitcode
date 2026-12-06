// The full-screen terminal UI: transcript, prompt, footer, Sats sidebar, dialogs and
// approvals on the alternate screen. The CLI drives it through the methods returned by
// createApp(); it never touches the agent loop itself.
import { createScreen } from "./screen.mjs";
import { createEditor, setText } from "./editor.mjs";
import { SAT_IDS } from "./theme.mjs";
import { strings } from "./strings.mjs";
import { readClipboard, writeClipboard } from "./clipboard.mjs";
import { satForTool } from "../sats/roles.mjs";
import { createRenderer, modeColor, sidebarVisible } from "./render.mjs";
import { createOverlays, diffDetail, argsDetail } from "./overlays.mjs";
import { createInputHandler } from "./input-handler.mjs";

const TICK_MS = 80;

/** Create the full-screen terminal UI controller. */
export function createApp({
  input = process.stdin, output = process.stdout, theme, lang = "en", caps = {},
  status = () => ({}), commands = [], argChoices = () => [], files = () => [], sessions = () => [],
  history = [], mouse = true, clipboard = { read: readClipboard, write: writeClipboard },
}) {
  const words = strings(lang);
  const screen = createScreen({ output: { write: (s) => rawWrite(s) }, truecolor: caps.truecolor !== false, color: caps.color !== false });
  const originalStdout = output.write.bind(output);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const rawWrite = (s) => originalStdout(s);

  const state = {
    blocks: [], editor: createEditor(history), mode: "build", busy: null, scroll: 0, sidebar: null, expanded: false,
    dialog: null, approval: null, question: null, inputWaiter: null, toast: null, frame: 0, interruptArmedAt: 0,
    satActivity: {}, activeSat: null, usage: { inputTokens: 0, outputTokens: 0 }, files: new Map(),
    menuIndex: 0, menuDismissed: false, newBelow: false, selection: null, contextMenu: null, mainWidth: 0,
  };
  const tools = new Map();
  let running = false, timer = null, scheduled = null, onInterrupt = () => {}, onExitRequest = () => {};

  // ---------- output capture: stray writes become transcript notes instead of tearing the screen
  const capture = (chunk, encoding, callback) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    appendNote(text);
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  };
  function appendNote(text) {
    const last = state.blocks.at(-1);
    if (last?.kind === "note" && last.open) { last.text += text; last.v++; }
    else push({ kind: "note", text, open: true });
    const block = state.blocks.at(-1);
    block.text = block.text.replace(/\n{3,}/g, "\n\n");
    if (block.text.endsWith("\n")) { block.text = block.text.replace(/\n+$/, ""); block.open = false; }
    requestRender();
  }

  function push(block) {
    const previous = state.blocks.at(-1);
    if (previous?.kind === "note") previous.open = false;
    block.v = 1;
    state.blocks.push(block);
    if (state.scroll > 0) state.newBelow = true;
    requestRender();
    return block;
  }
  const touch = (block) => { block.v++; requestRender(); };

  // ---------- lifecycle
  function render() {
    if (running) renderer.render();
  }
  function start() {
    if (running) return;
    running = true;
    screen.resize(output.columns || 80, output.rows || 24);
    rawWrite("\x1b[?1049h\x1b[?25l\x1b[?2004h" + (mouse ? "\x1b[?1002h\x1b[?1006h" : ""));
    if (input.isTTY) input.setRawMode(true);
    input.setEncoding("utf8");
    input.on("data", inputHandler.onData);
    input.resume();
    output.on("resize", onResize);
    output.write = capture;
    process.stderr.write = capture;
    process.on("exit", restoreTerminal);
    timer = setInterval(tick, TICK_MS);
    timer.unref?.();
    render();
  }
  function restoreTerminal() {
    originalStdout("\x1b[0m\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l");
  }
  function stop() {
    if (!running) return;
    running = false;
    clearInterval(timer);
    clearTimeout(scheduled);
    input.off("data", inputHandler.onData);
    output.off("resize", onResize);
    if (input.isTTY) input.setRawMode(false);
    input.pause();
    output.write = originalStdout;
    process.stderr.write = originalStderr;
    process.removeListener("exit", restoreTerminal);
    restoreTerminal();
  }
  function onResize() {
    screen.resize(output.columns || 80, output.rows || 24);
    render();
  }
  function tick() {
    const animating = state.busy || state.dialog?.loading || [...tools.values()].some((b) => b.status === "running");
    if (state.toast && Date.now() > state.toast.until) { state.toast = null; requestRender(); }
    if (animating) { state.frame++; requestRender(); }
  }
  function requestRender() {
    if (!running || scheduled) return;
    scheduled = setTimeout(() => { scheduled = null; render(); }, 16);
  }

  function toast(text, kind = "info", ms = 3500) {
    state.toast = { text, kind, until: Date.now() + ms };
    requestRender();
  }

  const ctx = {
    state, screen, theme, words, lang, commands, argChoices, files, sessions, status, clipboard, rawWrite,
    toast, render, requestRender,
    sidebarVisible: () => sidebarVisible(state, screen.cols),
    onInterrupt: () => onInterrupt(),
    onExitRequest: () => onExitRequest(),
  };
  const overlays = createOverlays(ctx);
  const inputHandler = createInputHandler({ ...ctx, overlays });
  ctx.actions = inputHandler;
  const renderer = createRenderer({ ...ctx, menuItems: inputHandler.menuItems });

  // ---------- public API used by the CLI presenter
  return {
    start, stop, toast, render,
    get running() { return running; },
    get mode() { return state.mode; },
    setMode(mode) { state.mode = mode; requestRender(); },
    onInterrupt(fn) { onInterrupt = fn; },
    onExitRequest(fn) { onExitRequest = fn; },
    readInput() {
      return new Promise((resolve) => { state.inputWaiter = resolve; requestRender(); });
    },
    ask(prompt, { secret = false, signal } = {}) {
      if (signal?.aborted) return Promise.resolve("");
      return new Promise((resolve) => {
        const abort = () => { if (state.question?.resolve === done) overlays.answerQuestion(""); };
        const done = (value) => { signal?.removeEventListener("abort", abort); resolve(value); };
        state.question = { prompt: String(prompt), secret, resolve: done, draft: state.editor.text };
        signal?.addEventListener("abort", abort, { once: true });
        setText(state.editor, "");
        requestRender();
      });
    },
    approve({ tool, sat, financial = false, readback, diff = "", args = {} }) {
      const detail = diff ? diffDetail(diff, theme) : argsDetail(args, theme);
      return new Promise((resolve) => {
        state.approval = { tool, sat, financial, readback, detail, resolve: (choice) => { state.approval = null; render(); resolve(choice); } };
        state.scroll = 0;
        render();
      });
    },
    select({ title, subtitle, items }) { return overlays.openDialog({ title, subtitle, items }); },
    user(text) { push(text.startsWith("/") ? { kind: "command", text } : { kind: "user", text, modeColor: modeColor(state.mode, theme) }); },
    note(text) { push({ kind: "note", text: String(text).replace(/\n+$/, "") }); },
    error(text) { push({ kind: "error", text: String(text) }); },
    assistantDelta(piece) {
      const last = state.blocks.at(-1);
      if (last?.kind === "assistant" && last.streaming) { last.text += piece; touch(last); }
      else push({ kind: "assistant", text: piece, streaming: true });
    },
    assistantEnd() {
      const last = state.blocks.at(-1);
      if (last?.kind === "assistant") { last.streaming = false; last.text = last.text.replace(/\s+$/, ""); touch(last); }
    },
    toolStart(id, { name, label, preview, sat }) {
      const block = push({ kind: "tool", name, label: label || name, preview, sat: sat || satForTool(name, { activeSatId: state.activeSat }), status: "running" });
      tools.set(id, block);
    },
    toolEnd(id, { status, result, output, diff, stat }) {
      const block = tools.get(id);
      if (!block) return;
      Object.assign(block, { status, result, output, diff, stat });
      tools.delete(id);
      touch(block);
    },
    runStart({ sat } = {}) {
      state.busy = { startedAt: Date.now(), sat };
      state.usage.outputTokens = 0;
      state.interruptArmedAt = 0;
      requestRender();
    },
    runEnd({ outcome = "ok", model, sat } = {}) {
      const durationMs = state.busy ? Date.now() - state.busy.startedAt : undefined;
      state.busy = null;
      state.satActivity = {};
      for (const block of tools.values()) { block.status = outcome === "cancelled" ? "denied" : "error"; touch(block); }
      tools.clear();
      push({ kind: "turn", sat, model, durationMs, outcome, files: [], inputTokens: state.usage.inputTokens, outputTokens: state.usage.outputTokens });
    },
    turnFiles(files = []) {
      if (!files.length) return;
      for (const f of files) {
        const prev = state.files.get(f.path) || { added: 0, removed: 0 };
        state.files.set(f.path, { added: prev.added + f.added, removed: prev.removed + f.removed });
      }
      const turn = state.blocks.findLast((b) => b.kind === "turn");
      if (turn) { turn.files = files; touch(turn); }
    },
    // Runtime bus events light up the Sat doing the work and keep token totals.
    busEvent(event) {
      const agent = SAT_IDS.includes(event.agentId) ? event.agentId : null;
      if (event.type === "run.started" && agent && event.parentRunId) state.activeSat = agent;
      if (event.type === "run.finished" && agent && event.parentRunId) state.activeSat = null;
      if (event.type === "model.usage") {
        state.usage.inputTokens = event.data.inputTokens ?? state.usage.inputTokens;
        state.usage.outputTokens += event.data.outputTokens || 0;
      }
      const sat = event.data?.tool ? satForTool(event.data.tool, { activeSatId: agent || state.activeSat }) : agent;
      if (sat) {
        if (event.type === "tool.started") state.satActivity[sat] = event.data.stage || "running";
        if (event.type === "approval.requested") state.satActivity[sat] = "waiting_approval";
        if (event.type === "tool.finished") delete state.satActivity[sat];
        if (event.type === "model.started" && agent) state.satActivity[agent] = "thinking";
      }
      if (event.type === "run.finished" && !event.parentRunId) state.satActivity = {};
      requestRender();
    },
    clear() { state.blocks = []; state.files.clear(); state.usage = { inputTokens: 0, outputTokens: 0 }; requestRender(); },
    snapshot() { render(); return screen.snapshot(); },
  };
}
