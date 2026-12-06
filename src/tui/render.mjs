// Frame layout and screen rendering for the TUI: home screen, transcript, prompt/approval panels, sidebar and overlays.
import { seg, wrapLine } from "./text.mjs";
import { stringWidth, truncate, truncateStart } from "./width.mjs";
import { layoutEditor } from "./editor.mjs";
import { renderBlock, groupBlocks, needsGap, SPINNER, formatTokens } from "./blocks.mjs";
import { SAT_GLYPH, SAT_IDS } from "./theme.mjs";
import { satStateLabel, visualState } from "../sat-states.mjs";
import { phrasesFor, PHRASE_MS, fmtElapsed } from "../work-meter.mjs";
import { orderedSelection } from "./input-handler.mjs";
import { dialogRows } from "./overlays.mjs";

const SIDEBAR_WIDTH = 36;
const SIDEBAR_AUTO_COLS = 120;
const MAX_EDITOR_ROWS = 8;
const MAX_MENU_ROWS = 8;
const PROMPT_MAX_WIDTH = 76;
const LOGO = ["█▀█ ", "█▀ █", "▀▀  "];

const satName = (id) => id[0].toUpperCase() + id.slice(1);

/** Determine whether the Sats sidebar is currently visible for the terminal width. */
export const sidebarVisible = (state, cols) => state.sidebar ?? cols >= SIDEBAR_AUTO_COLS;

/** Resolve the accent color associated with the current mode (build or plan). */
export const modeColor = (mode, theme) => (mode === "plan" ? theme.modePlan : theme.modeBuild);

/** Create a frame renderer bound to the TUI state, screen buffer and theme. */
export function createRenderer({ state, screen, theme, words, lang, status, menuItems }) {
  const renderCache = new WeakMap();
  const activeModeColor = () => modeColor(state.mode, theme);

  function blockLines(block, ctx) {
    const running = block.kind === "tool" && block.status === "running";
    const key = `${block.v}|${ctx.width}|${state.expanded}|${running ? state.frame : ""}|${state.mode}`;
    const cached = renderCache.get(block);
    if (cached?.key === key) return cached.lines;
    const lines = renderBlock(block, ctx);
    renderCache.set(block, { key, lines });
    return lines;
  }

  function transcriptLines(width) {
    const ctx = { theme, width, words, frame: state.frame, expanded: state.expanded, modeColor: activeModeColor() };
    const lines = [];
    let previous = null;
    for (const block of groupBlocks(state.blocks)) {
      const rendered = block.kind === "group" ? renderBlock(block, ctx) : blockLines(block, ctx);
      if (!rendered.length) continue;
      if (needsGap(previous, block)) lines.push([]);
      lines.push(...rendered);
      previous = block;
    }
    return lines;
  }

  function render() {
    const cols = screen.cols, rows = screen.rows;
    screen.begin();
    screen.fill(0, 0, cols, rows, { bg: theme.background });
    const sideW = sidebarVisible(state, cols) && cols >= 80 && state.blocks.length ? SIDEBAR_WIDTH : 0;
    const mainW = cols - sideW;
    const padX = mainW >= 60 ? 2 : 1;
    const contentW = Math.max(10, mainW - padX * 2);
    const home = !state.blocks.length;

    const promptW = home ? Math.min(contentW, PROMPT_MAX_WIDTH) : contentW;
    const promptX = home ? Math.floor((mainW - promptW) / 2) : padX;
    const panel = state.approval ? approvalPanel(promptW) : promptPanel(promptW);
    const panelH = panel.lines.length;
    const footerY = rows - 1;
    const metaY = footerY - 1;
    let panelY = metaY - panelH;
    if (home) panelY = Math.min(panelY, Math.max(LOGO.length + 6, Math.floor(rows / 2)));

    if (home) drawHome(mainW, panelY);
    else drawTranscript(padX, contentW, panelY - 1);

    drawPanel(promptX, panelY, promptW, panel);
    drawMeta(promptX, home ? panelY + panelH : metaY, promptW);
    drawFooter(mainW);
    if (sideW) drawSidebar(mainW, sideW, rows);
    if (!state.approval && !state.dialog) drawMenu(promptX, panelY, promptW);
    if (state.dialog) drawDialog(cols, rows);
    if (state.toast) drawToast(mainW);
    state.mainWidth = mainW;
    if (state.selection) {
      const [start, end] = orderedSelection(state.selection);
      screen.highlight(start, end, { minX: state.selection.region[0], maxX: state.selection.region[1], style: { bg: theme.borderStrong, fg: theme.strong } });
    }
    if (state.contextMenu) drawContextMenu();
    screen.flush();
  }

  function drawHome(mainW, panelY) {
    const top = Math.max(1, panelY - LOGO.length - 5);
    const logoW = 4;
    const x = Math.floor((mainW - logoW - 9) / 2);
    LOGO.forEach((row, i) => screen.text(x, top + i, row, { fg: theme.accent, bold: true }));
    screen.text(x + logoW + 2, top + 1, "bitcode", { fg: theme.strong, bold: true });
    const tag = words.tagline;
    screen.text(Math.floor((mainW - stringWidth(tag)) / 2), top + LOGO.length + 1, tag, { fg: theme.muted });
    const sats = SAT_IDS.map((id) => [seg(SAT_GLYPH[id], { fg: theme.sat[id] }), seg(` ${satName(id)} `, { fg: theme.text }), seg(words.roles[id], { fg: theme.faint })]);
    const line = sats.flatMap((s, i) => (i ? [seg("   "), ...s] : s));
    const width = line.reduce((w, s) => w + stringWidth(s.text), 0);
    if (width < mainW - 2) screen.line(Math.floor((mainW - width) / 2), top + LOGO.length + 3, line);
  }

  function drawTranscript(padX, width, bottom) {
    const top = 1;
    const height = Math.max(1, bottom - top);
    const lines = transcriptLines(width);
    const maxScroll = Math.max(0, lines.length - height);
    state.scroll = Math.min(state.scroll, maxScroll);
    const end = lines.length - state.scroll;
    const visible = lines.slice(Math.max(0, end - height), end);
    const startY = top + Math.max(0, height - visible.length);
    visible.forEach((line, i) => {
      const y = startY + i;
      if (line.rowBg) screen.fill(padX + (line.rowBgFrom || 0), y, width - (line.rowBgFrom || 0), 1, { bg: line.rowBg });
      screen.line(padX, y, line, padX + width);
    });
    if (state.scroll > 0) {
      const label = state.newBelow ? ` ${words.newMessages} ` : ` ↓ ${state.scroll} `;
      screen.text(padX + width - stringWidth(label), bottom - 1, label, { fg: theme.onAccent, bg: theme.accent });
    }
  }

  function promptPanel(width) {
    const inner = Math.max(4, width - 4);
    const q = state.question;
    const shown = q?.secret ? "•".repeat(Math.min(state.editor.text.length, inner - 1)) : state.editor.text;
    const cursor = q?.secret ? shown.length : state.editor.cursor;
    const layout = layoutEditor(shown, cursor, inner);
    let rowsShown = layout.rows, cursorRow = layout.cursorRow;
    if (rowsShown.length > MAX_EDITOR_ROWS) {
      const start = Math.max(0, Math.min(cursorRow - MAX_EDITOR_ROWS + 1, rowsShown.length - MAX_EDITOR_ROWS));
      rowsShown = rowsShown.slice(start, start + MAX_EDITOR_ROWS);
      cursorRow -= start;
    }
    const lines = [[]];
    if (q) {
      const count = q.secret && state.editor.text ? `  ${state.editor.text.length} ${lang === "it" ? "caratteri, nascosti" : "characters, hidden"}` : "";
      lines.push(...wrapLine([seg(q.prompt.replace(/\x1b\[[0-9;]*m/g, "").trim(), { fg: theme.accent, bold: true }), seg(count, { fg: theme.faint })], inner));
    }
    const placeholder = !state.editor.text && !q;
    for (const row of rowsShown) lines.push([seg(row, { fg: theme.strong })]);
    if (placeholder) lines[lines.length - 1] = [seg(state.mode === "plan" ? words.placeholderPlan : words.placeholder, { fg: theme.faint })];
    lines.push([]);
    const cursorLine = 1 + (q ? lines.length - rowsShown.length - 2 : 0) + cursorRow;
    return { lines, bar: q ? theme.accent : activeModeColor(), cursor: { row: cursorLine, col: layout.cursorCol } };
  }

  function approvalPanel(width) {
    const a = state.approval, inner = Math.max(10, width - 4);
    const sat = a.sat;
    const lines = [[]];
    lines.push([
      seg(sat ? SAT_GLYPH[sat] : "●", { fg: sat ? theme.sat[sat] : theme.accent }), seg(" "),
      seg(sat ? satName(sat) : "bitcode", { bold: true, fg: theme.strong }), seg(` ${words.wantsToUse} `, { fg: theme.muted }),
      seg(a.tool, { bold: true, fg: theme.strong }), seg(`  · ${a.financial ? words.youSign : words.waitingYes}`, { fg: theme.faint }),
    ]);
    if (a.readback) lines.push(...wrapLine([seg(a.readback, { bold: true, fg: theme.text })], inner));
    for (const l of a.detail.slice(0, 14)) lines.push(l.map((s) => ({ ...s, text: truncate(s.text, inner) })));
    if (a.detail.length > 14) lines.push([seg(`… ${a.detail.length - 14} ${words.more}`, { fg: theme.faint })]);
    lines.push([]);
    const key = (k, label, color) => [seg(` ${k} `, { fg: theme.onAccent, bg: color, bold: true }), seg(` ${label}   `, { fg: theme.text })];
    lines.push([...key("y", words.allow, theme.success), ...(a.financial ? [] : key("a", words.always, theme.info)), ...key("n", words.deny, theme.error)]);
    lines.push([]);
    return { lines, bar: a.financial ? theme.accent : theme.warning };
  }

  function drawPanel(x, y, width, panel) {
    screen.fill(x, y, width, panel.lines.length, { bg: theme.panel });
    for (let i = 0; i < panel.lines.length; i++) {
      screen.text(x, y + i, "┃", { fg: panel.bar, bg: theme.panel });
      screen.line(x + 2, y + i, panel.lines[i], x + width - 1, { bg: theme.panel });
    }
    if (panel.cursor && !state.dialog) screen.setCursor(x + 2 + panel.cursor.col, y + panel.cursor.row);
  }

  function drawMeta(x, y, width) {
    const s = status();
    const sat = state.activeSat || s.satId;
    if (state.busy) {
      const elapsed = Date.now() - state.busy.startedAt;
      const phrases = phrasesFor(state.busy.sat || "bitcode", lang);
      const phrase = phrases[Math.floor(elapsed / PHRASE_MS) % phrases.length];
      const color = state.busy.sat ? theme.sat[state.busy.sat] : theme.accent;
      const tokens = state.usage.outputTokens ? ` · ↓${formatTokens(state.usage.outputTokens)}` : "";
      let at = screen.text(x, y, SPINNER[state.frame % SPINNER.length], { fg: color });
      at = screen.text(at + 1, y, phrase + "…", { fg: theme.text });
      screen.text(at + 1, y, `${fmtElapsed(elapsed)}${tokens}`, { fg: theme.faint });
      const armed = Date.now() - state.interruptArmedAt < 2000;
      const hint = armed ? words.interruptAgain : words.interrupt;
      screen.text(x + width - stringWidth(hint), y, hint, { fg: armed ? theme.warning : theme.faint });
      return;
    }
    let at = screen.text(x, y, sat ? SAT_GLYPH[sat] : "●", { fg: sat ? theme.sat[sat] : theme.accent });
    at = screen.text(at + 1, y, sat ? satName(sat) : "bitcode", { fg: theme.text, bold: true });
    at = screen.text(at + 1, y, `· ${s.model || ""}`, { fg: theme.muted }, x + width);
    const hint = state.mode === "plan" ? "tab → build" : "tab → plan";
    if (at + stringWidth(hint) + 2 < x + width) screen.text(x + width - stringWidth(hint), y, hint, { fg: theme.faint });
  }

  function drawFooter(mainW) {
    const s = status(), y = screen.rows - 1;
    const label = state.mode === "plan" ? " PLAN " : " BUILD ";
    let x = screen.text(1, y, label, { fg: theme.onAccent, bg: activeModeColor(), bold: true });
    const where = s.cwd ? s.cwd.split("/").filter(Boolean).pop() + (s.branch ? `:${s.branch}` : "") : "";
    const facts = [where, s.profile, s.network, s.permission].filter(Boolean).join(" · ");
    const right = `ctrl+p ${words.commands}`;
    x = screen.text(x + 2, y, truncate(facts, Math.max(0, mainW - x - stringWidth(right) - 6)), { fg: theme.faint });
    if (x + stringWidth(right) + 2 < mainW) screen.text(mainW - stringWidth(right) - 1, y, right, { fg: theme.faint });
  }

  function drawSidebar(x0, width, rows) {
    screen.fill(x0, 0, width, rows, { bg: theme.panel });
    const s = status();
    const x = x0 + 2, w = width - 4, maxX = x0 + width - 2;
    let y = 1;
    const heading = (text) => { y++; screen.text(x, y++, text.toUpperCase(), { fg: theme.faint, bold: true }); };
    screen.text(x, y++, truncate(s.sessionName || words.newSession, w), { fg: theme.strong, bold: true });
    if (s.cwd) screen.text(x, y++, truncateStart(s.cwd, w), { fg: theme.faint });
    if (s.branch) screen.text(x, y++, truncate("⎇ " + s.branch, w), { fg: theme.faint });

    heading(words.sats);
    for (const id of SAT_IDS) {
      const activity = state.satActivity[id];
      const working = activity && visualState(activity) !== "idle";
      const glyph = working ? SPINNER[state.frame % SPINNER.length] : SAT_GLYPH[id];
      let at = screen.text(x, y, glyph, { fg: theme.sat[id] });
      at = screen.text(at + 1, y, satName(id).padEnd(7), { fg: working || s.satId === id ? theme.strong : theme.text, bold: s.satId === id });
      const label = working ? satStateLabel(id, activity, lang).label : words.roles[id];
      screen.text(at + 1, y++, truncate(label, maxX - at - 1), { fg: working ? theme.sat[id] : theme.faint });
    }

    heading(words.context);
    const used = state.usage.inputTokens || s.estimatedTokens || 0;
    screen.text(x, y++, `${formatTokens(used)} ${words.tokens}`, { fg: theme.text });
    if (state.usage.outputTokens) screen.text(x, y++, `↓ ${formatTokens(state.usage.outputTokens)} ${lang === "it" ? "generati" : "generated"}`, { fg: theme.faint });

    const steps = s.plan || [];
    if (steps.length && y < rows - 6) {
      heading(words.plan);
      for (const step of steps) {
        if (y >= rows - 4) break;
        const mark = step.status === "completed" ? "☑" : step.status === "in_progress" ? "◐" : "☐";
        const color = step.status === "in_progress" ? theme.warning : step.status === "completed" ? theme.faint : theme.text;
        screen.text(x, y++, truncate(`${mark} ${step.step}`, w), { fg: color, strike: step.status === "completed" });
      }
    }
    if (state.files.size && y < rows - 5) {
      heading(words.files);
      for (const [file, stat] of [...state.files].slice(-8)) {
        if (y >= rows - 3) break;
        const counts = `+${stat.added} -${stat.removed}`;
        screen.text(x, y, truncate(file, w - counts.length - 1), { fg: theme.text });
        const cx = maxX - counts.length;
        screen.text(cx, y, `+${stat.added}`, { fg: theme.diffAdd });
        screen.text(cx + String(stat.added).length + 2, y++, `-${stat.removed}`, { fg: theme.diffDel });
      }
    }
    const mcp = s.mcp || [];
    if (mcp.length && y < rows - 4) {
      heading(words.mcp);
      for (const server of mcp) {
        if (y >= rows - 2) break;
        const at = screen.text(x, y, "●", { fg: server.ok ? theme.success : theme.error });
        screen.text(at + 1, y++, truncate(server.name, w - 2), { fg: theme.text });
      }
    }
    if (s.version) screen.text(x, rows - 2, `bitcode ${s.version}`, { fg: theme.faint });
  }

  function drawMenu(x, panelY, width) {
    const items = menuItems();
    if (!items) return;
    state.menuIndex = Math.min(state.menuIndex, items.length - 1);
    const count = Math.min(items.length, MAX_MENU_ROWS);
    const start = Math.max(0, Math.min(state.menuIndex - count + 1, items.length - count));
    const shown = items.slice(start, start + count);
    const top = panelY - count - 1;
    const labelW = Math.min(Math.max(...shown.map((i) => stringWidth(i.label))) + 2, Math.floor(width * 0.6));
    screen.fill(x, top, width, count + 1, { bg: theme.element });
    shown.forEach((item, i) => {
      const selected = start + i === state.menuIndex;
      const y = top + i;
      if (selected) screen.fill(x, y, width, 1, { bg: theme.elevated });
      screen.text(x + 1, y, selected ? "›" : " ", { fg: theme.accent });
      screen.text(x + 3, y, truncate(item.label, labelW), { fg: selected ? theme.strong : theme.text, bold: selected });
      if (item.hint) screen.text(x + 3 + labelW + 1, y, truncate(item.hint, width - labelW - 6), { fg: theme.faint });
    });
    const more = items.length > count ? ` · ${items.length - count} more` : "";
    screen.text(x + 3, top + count, `↑↓ · tab · ⏎ · esc${more}`, { fg: theme.faint });
  }

  function drawDialog(cols, rows) {
    const d = state.dialog, list = dialogRows(d);
    const width = Math.min(72, cols - 4), height = Math.min(18, rows - 4);
    const x = Math.floor((cols - width) / 2), y = Math.max(1, Math.floor((rows - height) / 3));
    screen.fill(x, y, width, height, { bg: theme.element });
    const titleEnd = screen.text(x + 2, y + 1, d.title, { fg: theme.strong, bold: true });
    if (d.subtitle) screen.text(titleEnd + 2, y + 1, truncate(d.subtitle, width - (titleEnd - x) - 10), { fg: theme.faint });
    screen.text(x + width - 5, y + 1, "esc", { fg: theme.faint });
    const filter = d.filter || words.filter;
    screen.text(x + 2, y + 2, "› ", { fg: theme.accent });
    const end = screen.text(x + 4, y + 2, filter, { fg: d.filter ? theme.strong : theme.faint });
    screen.setCursor(d.filter ? end : x + 4, y + 2);
    const visible = height - 6;
    const footer = lang === "it" ? "↑↓ muovi · ⏎ scegli · ← esc indietro · scrivi per filtrare" : "↑↓ move · ⏎ select · ← esc back · type to filter";
    screen.text(x + 2, y + height - 1, truncate(footer, width - 4), { fg: theme.faint });
    if (d.loading || d.error || !list.length) {
      const message = d.loading ? `${SPINNER[state.frame % SPINNER.length]} ${lang === "it" ? "carico…" : "loading…"}` : d.error || (lang === "it" ? "nessun risultato" : "no matches");
      screen.text(x + 2, y + 4, message, { fg: d.error ? theme.error : theme.faint });
      return;
    }
    d.index = Math.min(d.index, Math.max(0, list.length - 1));
    const start = Math.max(0, Math.min(d.index - visible + 1, list.length - visible));
    const labelW = Math.min(34, Math.max(8, ...list.map((i) => stringWidth(i.label) + (i.sat ? 2 : 0))) + 2);
    list.slice(start, start + visible).forEach((item, i) => {
      const row = y + 4 + i, selected = start + i === d.index;
      if (selected) screen.fill(x + 1, row, width - 2, 1, { bg: theme.elevated });
      screen.text(x + 2, row, selected ? "›" : item.current ? "●" : " ", { fg: item.current && !selected ? theme.success : theme.accent });
      let at = x + 4;
      if (item.sat) at = screen.text(at, row, SAT_GLYPH[item.sat] + " ", { fg: theme.sat[item.sat] });
      screen.text(at, row, truncate(item.label, labelW - (at - x - 4)), { fg: item.muted ? theme.faint : selected ? theme.strong : theme.text, bold: selected });
      if (item.hint) screen.text(x + 4 + labelW + 1, row, truncate(item.hint, width - labelW - 8), { fg: item.hintColor ? theme[item.hintColor] : theme.faint });
    });
  }

  function drawContextMenu() {
    const m = state.contextMenu;
    screen.fill(m.x, m.y, m.width, m.items.length + 2, { bg: theme.elevated });
    m.items.forEach((item, i) => {
      const y = m.y + 1 + i;
      if (i === m.index) screen.fill(m.x, y, m.width, 1, { bg: theme.borderStrong });
      screen.text(m.x + 2, y, item.label, { fg: theme.strong, bold: i === m.index });
    });
  }

  function drawToast(mainW) {
    const t = state.toast;
    const text = ` ${t.text} `;
    const color = t.kind === "error" ? theme.error : t.kind === "success" ? theme.success : theme.info;
    const x = Math.max(0, mainW - stringWidth(text) - 2);
    screen.text(x - 1, 1, "▎", { fg: color, bg: theme.element });
    screen.text(x, 1, truncate(text, mainW - 2), { fg: theme.text, bg: theme.element });
  }

  return { render };
}
