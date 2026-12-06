// Keyboard, completion menu, mouse selection and clipboard handling for the TUI.
import { parseKeys } from "./keys.mjs";
import { edit, remember, setText } from "./editor.mjs";
import { fuzzyFiles } from "./files.mjs";

const MOUSE_LEFT = 0, MOUSE_MIDDLE = 1, MOUSE_RIGHT = 2, MOUSE_MOTION = 32;

/** Return selection endpoints ordered top-to-bottom, left-to-right. */
export function orderedSelection(selection) {
  const { anchor, head } = selection;
  return anchor.y < head.y || (anchor.y === head.y && anchor.x <= head.x) ? [anchor, head] : [head, anchor];
}

/** Extract trimmed text covered by the current screen selection. */
export function selectedText(screen, selection) {
  if (!selection) return "";
  const [start, end] = orderedSelection(selection);
  const [minX, maxX] = selection.region;
  return screen.textRange(start, end, { minX, maxX }).replace(/^\s*[┃▎]\s?/gm, "").trim();
}

/** Create input, completion, mouse selection and prompt action handlers. */
export function createInputHandler(ctx) {
  const { state, screen, words, lang, commands, argChoices, files, clipboard, rawWrite, toast, render, requestRender } = ctx;
  let fileList = null;

  function menuItems() {
    if (state.menuDismissed || state.question || state.approval) return null;
    const text = state.editor.text;
    const slash = /^\/(\S*)$/.exec(text);
    if (slash) {
      const q = slash[1].toLowerCase();
      const rows = commands.filter((c) => c.name.toLowerCase().startsWith(q))
        .concat(q ? commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []);
      return rows.length ? rows.map((c) => ({ label: "/" + c.name, hint: c.hint, group: c.group, insert: c.args && !c.optional ? `/${c.name} ` : `/${c.name}`, submit: !c.args || c.optional, completeWith: c.args ? `/${c.name} ` : `/${c.name}` })) : null;
    }
    const arg = /^\/(\S+) (\S*)$/.exec(text);
    if (arg) {
      const choices = argChoices(arg[1]) || [];
      const rows = choices.filter((c) => c.value.toLowerCase().startsWith(arg[2].toLowerCase()));
      return rows.length ? rows.map((c) => ({ label: c.value, hint: c.hint, insert: `/${arg[1]} ${c.value}`, submit: true })) : null;
    }
    const mention = /(?:^|\s)@(\S*)$/.exec(text.slice(0, state.editor.cursor));
    if (mention) {
      fileList ??= files();
      const rows = fuzzyFiles(fileList, mention[1]);
      const head = text.slice(0, state.editor.cursor - mention[1].length);
      return rows.length ? rows.map((f) => ({ label: "@" + f, hint: "", insert: head + f + " " + text.slice(state.editor.cursor), submit: false, keepCursor: (head + f + " ").length })) : null;
    }
    return null;
  }

  function acceptMenu(item) {
    setText(state.editor, item.insert);
    if (item.keepCursor != null) state.editor.cursor = item.keepCursor;
    state.menuIndex = 0;
    if (item.submit) return submit();
    requestRender();
  }

  function onData(data) {
    for (const key of parseKeys(data)) handleKey(key);
  }

  function handleKey(key) {
    const overlays = ctx.overlays;
    if (key.name === "mouse") return handleMouse(key);
    if (state.contextMenu) return overlays.contextMenuKey(key);
    if (state.selection && !state.selection.dragging) { state.selection = null; requestRender(); }
    if (key.name === "ctrl-v") return pasteFromClipboard();
    // A pasted key or password never carries the line breaks or spaces around it.
    if (key.name === "paste" && state.question?.secret) key = { ...key, text: key.text.replace(/\s+/g, "") };
    if (state.dialog) return overlays.dialogKey(key);
    if (state.approval) return overlays.approvalKey(key);
    if (key.name === "ctrl-c") return ctrlC();
    if (key.name === "ctrl-d" && !state.editor.text && !state.question) return finishInput(null);
    if (key.name === "escape" && state.busy && !state.question) return escapeInterrupt();
    if (key.name === "pageup") return scrollBy(Math.floor((screen.rows - 8) / 2));
    if (key.name === "pagedown") return scrollBy(-Math.floor((screen.rows - 8) / 2));
    if (key.name === "ctrl-b") return toggleSidebar();
    if (key.name === "ctrl-o") return toggleExpanded();
    if (key.name === "ctrl-p" && !state.question) return overlays.openPalette();
    if (key.name === "ctrl-l" && !state.question) return overlays.openSessions();

    const items = menuItems();
    if (items) {
      if (key.name === "up" || key.name === "down") {
        state.menuIndex = (state.menuIndex + (key.name === "up" ? -1 : 1) + items.length) % items.length;
        return render();
      }
      if (key.name === "tab") { const item = items[state.menuIndex]; return acceptMenu({ ...item, insert: item.completeWith || item.insert, submit: false }); }
      if (key.name === "enter" && !key.alt && !key.shift) return acceptMenu(items[state.menuIndex]);
      if (key.name === "escape") { state.menuDismissed = true; return render(); }
    }
    if ((key.name === "tab" || key.name === "backtab") && !state.question) return toggleMode();
    if (key.name === "enter") {
      if (key.alt || key.shift) return editorKey({ name: "newline" });
      if (state.editor.text.endsWith("\\") && !state.question) { state.editor.text = state.editor.text.slice(0, -1); state.editor.cursor = state.editor.text.length; return editorKey({ name: "newline" }); }
      return submit();
    }
    if (key.name === "ctrl-j") return editorKey({ name: "newline" });
    if (key.name === "escape") return;
    editorKey(key);
  }

  function editorKey(key) {
    if (edit(state.editor, key)) {
      state.menuDismissed = false;
      if (["text", "paste", "backspace", "delete", "ctrl-u", "ctrl-k", "ctrl-w", "newline"].includes(key.name)) state.menuIndex = 0;
      render();
    }
  }

  // mouse: wheel scrolls, drag selects and copies, right click opens Copy/Paste, middle click pastes
  function handleMouse(key) {
    const overlays = ctx.overlays;
    if (key.button === 64) return key.press && (state.dialog ? overlays.moveDialog(-1) : scrollBy(3));
    if (key.button === 65) return key.press && (state.dialog ? overlays.moveDialog(1) : scrollBy(-3));
    const button = key.button & 3, motion = Boolean(key.button & MOUSE_MOTION);
    if (state.contextMenu) {
      if (key.press && !motion && button === MOUSE_LEFT) {
        const m = state.contextMenu, index = key.y - m.y - 1;
        if (key.x >= m.x && key.x < m.x + m.width && index >= 0 && index < m.items.length) return overlays.runContextItem(m.items[index]);
      }
      if (key.press && !motion) { state.contextMenu = null; render(); }
      return;
    }
    if (button === MOUSE_LEFT && key.press && !motion) {
      const region = key.x >= state.mainWidth ? [state.mainWidth, screen.cols] : [0, state.mainWidth || screen.cols];
      state.selection = { anchor: { x: key.x, y: key.y }, head: { x: key.x, y: key.y }, dragging: true, region };
      return;
    }
    if (button === MOUSE_LEFT && motion && state.selection?.dragging) {
      state.selection.head = { x: key.x, y: key.y };
      return requestRender();
    }
    if (!key.press && state.selection?.dragging) {
      const sel = state.selection;
      sel.dragging = false;
      if (sel.anchor.x === sel.head.x && sel.anchor.y === sel.head.y) { state.selection = null; return render(); }
      return copySelection();
    }
    if (button === MOUSE_RIGHT && key.press && !motion) return overlays.openContextMenu(key.x, key.y);
    if (button === MOUSE_MIDDLE && key.press && !motion) return pasteFromClipboard({ primary: true });
  }

  function copyText(text) {
    if (!text) return;
    const ok = clipboard.write(text, { write: rawWrite });
    toast(ok ? (lang === "it" ? "copiato" : "copied") : (lang === "it" ? "copiato nel terminale (OSC 52)" : "copied via the terminal (OSC 52)"), "success", 1500);
  }

  function copySelection() {
    copyText(selectedText(screen, state.selection));
    render();
  }

  function pasteFromClipboard({ primary = false } = {}) {
    const text = clipboard.read({ primary });
    if (text == null) return toast(lang === "it" ? "appunti non disponibili: usa ctrl+shift+v" : "clipboard unavailable: use ctrl+shift+v", "error", 4000);
    if (text) handleKey({ name: "paste", text: text.replace(/\r\n?/g, "\n") });
  }

  function lastAnswer() {
    return state.blocks.findLast((b) => b.kind === "assistant")?.text || "";
  }

  function scrollBy(delta) {
    state.scroll = Math.max(0, state.scroll + delta);
    if (state.scroll === 0) state.newBelow = false;
    render();
  }

  function ctrlC() {
    if (state.question) return ctx.overlays.answerQuestion("");
    if (state.busy) return ctx.onInterrupt();
    if (state.editor.text) { setText(state.editor, ""); return render(); }
    finishInput(null);
  }

  function escapeInterrupt() {
    const now = Date.now();
    if (now - state.interruptArmedAt < 2000) { state.interruptArmedAt = 0; ctx.onInterrupt(); }
    else state.interruptArmedAt = now;
    render();
  }

  function toggleMode() {
    state.mode = state.mode === "build" ? "plan" : "build";
    render();
  }

  function toggleSidebar() {
    state.sidebar = !ctx.sidebarVisible();
    render();
  }

  function toggleExpanded() {
    state.expanded = !state.expanded;
    render();
  }

  function submit() {
    if (state.question) return ctx.overlays.answerQuestion(state.editor.text);
    const text = state.editor.text.trim();
    if (!text) return;
    if (!state.inputWaiter) { toast(words.working + "…", "info"); return; }
    remember(state.editor, text);
    setText(state.editor, "");
    state.scroll = 0;
    state.newBelow = false;
    const line = state.mode === "plan" && !text.startsWith("/") ? `/plan ${text}` : text;
    finishInput(line, text);
  }

  function finishInput(line, typed = line) {
    const waiter = state.inputWaiter;
    if (!waiter) { if (line === null) ctx.onExitRequest(); return; }
    state.inputWaiter = null;
    waiter({ line, typed });
    render();
  }

  return {
    onData, menuItems, scrollBy, toggleMode, toggleSidebar, toggleExpanded, submit,
    selectedText: () => selectedText(screen, state.selection),
    lastAnswer, copyText, copySelection, pasteFromClipboard,
  };
}
