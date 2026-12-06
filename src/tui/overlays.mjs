// Modal overlays for the TUI: command/session picker dialogs, approvals, questions and context menus.
import { stringWidth } from "./width.mjs";
import { seg } from "./text.mjs";
import { setText } from "./editor.mjs";

/** Filter dialog items against the active query string. */
export function dialogRows(dialog) {
  const q = dialog.filter.toLowerCase();
  return q ? dialog.items.filter((i) => `${i.label} ${i.hint || ""}`.toLowerCase().includes(q)) : dialog.items;
}

// Approval details: coloured diff lines, or arguments as "key  value" rows instead of raw JSON.
export function diffDetail(diff, theme) {
  return diff.split("\n").map((l) => {
    const style = l.startsWith("+") ? { fg: theme.diffAdd, bg: theme.diffAddBg } : l.startsWith("-") ? { fg: theme.diffDel, bg: theme.diffDelBg } : { fg: theme.faint };
    return [seg(l, style)];
  });
}

/** Format tool arguments as aligned key/value rows for the approval card. */
export function argsDetail(args, theme) {
  const keyWidth = Math.min(14, Math.max(0, ...Object.keys(args).map((k) => k.length)) + 2);
  return Object.entries(args).flatMap(([key, value]) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.split("\n").map((line, i) => [seg((i ? "" : key).padEnd(keyWidth), { fg: theme.faint }), seg(line, { fg: theme.text })]);
  });
}

/** Create handlers for dialogs, palette/session pickers, approvals, questions and context menus. */
export function createOverlays(ctx) {
  const { state, screen, words, lang, commands, sessions, toast, render, requestRender } = ctx;

  // items may be a promise (e.g. models fetched from a provider): the dialog shows a loading row meanwhile.
  function openDialog({ title, subtitle, items, onPick }) {
    return new Promise((resolve) => {
      const dialog = {
        title, subtitle, items: Array.isArray(items) ? items : [], loading: !Array.isArray(items), filter: "", index: 0,
        resolve: (item) => { state.dialog = null; render(); resolve(item); onPick?.(item); },
      };
      state.dialog = dialog;
      if (dialog.loading) Promise.resolve(items).then((list) => {
        dialog.items = list || [];
        dialog.loading = false;
        const current = dialog.items.findIndex((i) => i.current);
        if (current >= 0) dialog.index = current;
        requestRender();
      }, (err) => { dialog.loading = false; dialog.error = err.message; requestRender(); });
      else {
        const current = dialog.items.findIndex((i) => i.current);
        if (current >= 0) dialog.index = current;
      }
      render();
    });
  }

  function moveDialog(delta) {
    const rows = dialogRows(state.dialog);
    if (!rows.length) return;
    state.dialog.index = (state.dialog.index + delta + rows.length) % rows.length;
    render();
  }

  function dialogKey(key) {
    const d = state.dialog;
    if (key.name === "escape" || key.name === "ctrl-c" || (key.name === "ctrl-p" && d.title === words.palette)) return d.resolve(null);
    if (key.name === "up") return moveDialog(-1);
    if (key.name === "down" || key.name === "tab") return moveDialog(1);
    if (key.name === "enter") { const item = dialogRows(d)[d.index]; return item ? d.resolve(item) : undefined; }
    if (key.name === "left" && !d.filter) return d.resolve(null);
    if (key.name === "backspace") { d.filter = d.filter.slice(0, -1); d.index = 0; return render(); }
    if (key.name === "text" || key.name === "paste") { d.filter += key.text; d.index = 0; return render(); }
  }

  function openPalette() {
    const items = [
      ...commands.map((c) => ({ label: "/" + c.name, hint: c.hint, group: c.group, command: c })),
      { label: "Tab", hint: `${words.mode}: build ⇄ plan`, action: "mode" },
      { label: "Ctrl+B", hint: words.sidebar, action: "sidebar" },
      { label: "Ctrl+O", hint: "expand / collapse tool output", action: "expand" },
    ];
    openDialog({ title: words.palette, items, onPick: (item) => {
      if (!item) return;
      if (item.action === "mode") return ctx.actions.toggleMode();
      if (item.action === "sidebar") return ctx.actions.toggleSidebar();
      if (item.action === "expand") return ctx.actions.toggleExpanded();
      setText(state.editor, item.command.args ? `/${item.command.name} ` : `/${item.command.name}`);
      if (!item.command.args) ctx.actions.submit(); else render();
    } });
  }

  function openSessions() {
    const items = sessions();
    if (!items.length) return toast(lang === "it" ? "nessuna sessione salvata" : "no saved sessions", "info");
    openDialog({ title: words.session, items, onPick: (item) => {
      if (!item) return;
      setText(state.editor, `/session load ${item.id}`);
      ctx.actions.submit();
    } });
  }

  function approvalKey(key) {
    const a = state.approval;
    const choice = key.name === "text" ? key.text.toLowerCase() : key.name;
    if (choice === "y") return a.resolve("once");
    if (choice === "a" && !a.financial) return a.resolve("always");
    if (["n", "escape", "ctrl-c"].includes(choice)) return a.resolve("deny");
    if (key.name === "pageup") return ctx.actions.scrollBy(5);
    if (key.name === "pagedown") return ctx.actions.scrollBy(-5);
  }

  function answerQuestion(value) {
    const q = state.question;
    state.question = null;
    setText(state.editor, q.draft);
    render();
    q.resolve(value);
  }

  function openContextMenu(x, y) {
    const it = lang === "it";
    const items = [
      ...(ctx.actions.selectedText() ? [{ label: it ? "Copia" : "Copy", action: "copy" }] : []),
      { label: it ? "Incolla" : "Paste", action: "paste" },
      ...(ctx.actions.lastAnswer() ? [{ label: it ? "Copia ultima risposta" : "Copy last answer", action: "answer" }] : []),
    ];
    const width = Math.max(...items.map((i) => stringWidth(i.label))) + 4;
    state.contextMenu = { x: Math.min(x, screen.cols - width - 1), y: Math.min(y, screen.rows - items.length - 2), width, items, index: 0 };
    render();
  }

  function runContextItem(item) {
    state.contextMenu = null;
    if (item.action === "copy") ctx.actions.copySelection();
    if (item.action === "answer") ctx.actions.copyText(ctx.actions.lastAnswer());
    if (item.action === "paste") ctx.actions.pasteFromClipboard();
    state.selection = null;
    render();
  }

  function contextMenuKey(key) {
    const m = state.contextMenu;
    if (key.name === "up" || key.name === "down") { m.index = (m.index + (key.name === "up" ? -1 : 1) + m.items.length) % m.items.length; return render(); }
    if (key.name === "enter") return runContextItem(m.items[m.index]);
    state.contextMenu = null;
    render();
  }

  return { openDialog, moveDialog, dialogKey, openPalette, openSessions, approvalKey, answerQuestion, openContextMenu, runContextItem, contextMenuKey };
}
