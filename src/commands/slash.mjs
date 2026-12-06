import { writeFileSync } from "node:fs";
import path from "node:path";
import { agentLimits } from "../agent.mjs";
import { agentsDir, findAgent } from "../agents.mjs";
import { satCards } from "../cli-brand.mjs";
import { listText, mcpText, satInfoText, statusText } from "../cli-format.mjs";
import { applyModel, pickLanguage, pickModel, pickPermission, pickProfile, pickProvider, pickSat, settingsMenu } from "../cli-pickers.mjs";
import { loadCommands } from "../commands.mjs";
import { allProviders, configGet, configPath, configSet, resolveModel, saveConfig } from "../config.mjs";
import { compactContext, contextStats, loadSkills } from "../context.mjs";
import { expandMentions } from "../mentions.mjs";
import { latestPlan, savePlan } from "../plans.mjs";
import { PROFILES } from "../project.mjs";
import { providerHealth } from "../providers.mjs";
import { isMutating } from "../runtime.mjs";
import { satLang } from "../sat-states.mjs";
import { satHistory, satWorkspace } from "../sat-workspace.mjs";
import { findSat, loadSats } from "../sats.mjs";
import { exportSession, listSessions, loadSession, newSessionId, saveSession } from "../session.mjs";
import { providerAdd, providerLogin, providerRows } from "../settings.mjs";
import { runSubagent } from "../subagents.mjs";
import { detectCaps } from "../term-caps.mjs";
import * as t from "../theme.mjs";
import { doctorLines, ensureRuntimeProvider, idleLines, localSections, machineLine, providerLines, resolveFallbacks } from "./doctor.mjs";
import { helpText } from "./help.mjs";
import { buildHooks, getScreenUi, out, printData, printTurnSummary, redact, runWithInterrupt, withInterrupt } from "./runtime.mjs";

// Full-screen versions of the settings commands: arrow-key pickers instead of typed numbers.
function screenSettings(ctx, ui) {
  const lang = satLang();
  const model = async () => {
    const spec = await pickModel({ ui, config: ctx.config, activeSpec: ctx.getActive().spec, lang });
    if (!spec) return;
    try {
      const next = applyModel({ spec, config: ctx.config, setActive: ctx.setActive });
      ui.toast(`${next.spec} · ${lang === "it" ? "salvato come predefinito" : "saved as default"}`, "success");
    } catch (err) { ui.toast(err.message, "error", 6000); }
  };
  const profile = async () => {
    const next = await pickProfile({ ui, current: ctx.profile || "code", lang });
    if (next && next !== ctx.profile) { await handleSlash(`/profile ${next}`, ctx); ctx.profile = next; }
  };
  const permission = async () => {
    const next = await pickPermission({ ui, current: ctx.permissions?.mode, lang });
    if (!next || !ctx.permissions || next === ctx.permissions.mode) return;
    ctx.config.permissions = { ...ctx.config.permissions, mode: next };
    saveConfig(ctx.config);
    // The sandbox is chosen when tools are built, so full-auto takes effect on the next start.
    if (next === "full-auto") return ui.toast(lang === "it" ? "full-auto salvato: riavvia bitcode per la sandbox" : "full-auto saved: restart bitcode for the sandbox", "info", 6000);
    ctx.permissions.mode = next;
    ui.toast(`${lang === "it" ? "permessi" : "permissions"}: ${next}`, "success");
  };
  const sat = async () => {
    const next = await pickSat({ ui, current: ctx.session.satId, lang });
    if (next === null) return;
    if (next) await handleSlash(`/sat ${next}`, ctx);
    else { delete ctx.session.satId; ctx.persist?.(); ui.toast("bitcode", "success"); }
  };
  const keys = async () => {
    const name = await pickProvider({ ui, config: ctx.config, lang });
    if (!name) return;
    const result = await providerAdd(ctx.config, name);
    ui.toast(result.msg, result.ok ? "success" : "error", 5000);
    if (result.ok) try { ctx.setActive(resolveModel({ cliModel: ctx.getActive().spec, config: ctx.config })); } catch { /* the key belongs to another provider */ }
  };
  const language = async () => {
    const next = await pickLanguage({ ui, current: satLang() });
    if (!next || next === satLang()) return;
    ctx.config.lang = next;
    saveConfig(ctx.config);
    ui.toast(next === "it" ? "Italiano: vale dal prossimo avvio" : "English: applies on the next start", "success", 5000);
  };
  return {
    model,
    profile,
    permission,
    sat,
    keys,
    language,
    menu: () => settingsMenu({
      ui,
      lang,
      actions: { model, profile, permission, sat, keys, language },
      read: () => ({
        model: ctx.getActive().spec,
        profile: ctx.profile || "code",
        permission: ctx.permissions?.mode,
        sat: ctx.session.satId,
        language: ctx.config.lang === "it" ? "Italiano" : "English",
      }),
    }),
  };
}

export async function handleSlash(input, ctx) {
  const [cmd, ...rest] = input.slice(1).split(/\s+/).filter(Boolean);
  const arg = rest.join(" ");
  const screenUi = getScreenUi();
  if (screenUi && ctx.setActive) {
    const pick = screenSettings(ctx, screenUi);
    if (cmd === "models" || (cmd === "model" && !arg)) return pick.model();
    if (cmd === "profile" && !arg) return pick.profile();
    if (cmd === "sat" && !arg) return pick.sat();
    if (cmd === "setting" || cmd === "settings" || (cmd === "config" && !arg)) return pick.menu();
    if (cmd === "login" && !arg) return pick.keys();
    if (cmd === "session" && rest[0] === "load" && !rest[1]) {
      const list = listSessions(ctx.cwd);
      const choice = list.length ? await screenUi.select({
        title: "Session",
        items: list.map((x) => ({ label: x.name || x.id, value: x.id, hint: `${x.messageCount} msg${x.model ? " · " + x.model : ""}`, current: x.id === ctx.session.id })),
      }) : null;
      if (!choice) return;
      return handleSlash(`/session load ${choice.value}`, ctx);
    }
  }
  switch (cmd) {
    case "sats": {
      const caps = detectCaps();
      if (caps.level !== "text") return out(satCards(loadSats(), caps));
      return printData(loadSats().map(({ id, role }) => ({ id, role })));
    }
    case "sat": {
      try {
        const [action, name, extra] = rest;
        if (extra || !action || (name && !["info", "workspace"].includes(action))) {
          throw new Error("usage: /sat <name> | /sat info <name> | /sat workspace <name>");
        }
        const sat = findSat(["info", "workspace"].includes(action) ? name : action);
        if (action === "info") return out(satInfoText({ ...sat, ...satWorkspace(sat.id), history: satHistory(sat.id, { cwd: ctx.cwd }) }));
        if (action === "workspace") return out(satWorkspace(sat.id).workspace);
        ctx.session.satId = sat.id;
        ctx.persist?.();
        out(t.ok(`Sat: ${sat.name} · ${sat.role}`));
      } catch (error) { out(t.danger(error.message)); }
      return;
    }
    case "exit":
    case "quit":
      return "exit";
    case "reset":
      delete ctx.session.satId;
      ctx.messages.length = 0;
      ctx.session.id = newSessionId();
      ctx.session.name = null;
      if (ctx.plan) ctx.plan.steps = [];
      if (screenUi) { screenUi.clear(); screenUi.toast("history cleared", "success"); return; }
      out(t.faint("history cleared"));
      return;
    case "tools":
      for (const tool of ctx.tools.filter((x) => !arg || x.name.includes(arg))) {
        out(`${tool.name}${isMutating(tool) ? " [approval]" : ""} — ${tool.description || ""}`);
      }
      return;
    case "profile": {
      if (!arg) { out(t.faint(`profile: ${ctx.profile || "code"}`)); return; }
      if (!PROFILES.has(arg)) { out(t.danger("usage: /profile [code|bitcoin|rgb]")); return; }
      if (!ctx.setProfile) { out(t.danger("profile switching is unavailable in this command")); return; }
      try {
        ctx.setProfile(arg);
        saveConfig(ctx.config);
        out(t.ok(`switched to ${arg} profile`));
      } catch (err) { out(t.danger(`profile switch failed: ${err.message}`)); }
      return;
    }
    case "diff":
      out(ctx.checkpoint?.diff?.() || t.faint("No checkpoint for this turn."));
      return;
    case "undo": {
      const result = ctx.checkpoint?.undo?.() || { ok: false, error: "no agent checkpoint to undo" };
      if (result.ok) out(t.ok(`restored ${result.files.length} file(s): ${result.files.join(", ") || "no file changes"}`));
      else {
        out(t.danger(result.error));
        if (result.conflicts?.length) out(t.faint(`conflicts: ${result.conflicts.join(", ")}`));
      }
      return;
    }
    case "model":
      if (!arg) { out(t.faint("active model: ") + t.body(ctx.getActive().spec)); return; }
      try {
        const next = resolveModel({ cliModel: arg, config: ctx.config });
        ctx.setActive(next);
        out(t.ok(`switched to ${next.spec}`));
      } catch (err) { out(t.danger(err.message)); }
      return;
    case "models":
      return slashModels(ctx);
    case "subagent":
      return slashSubagent(rest, arg, ctx);
    case "skills":
      return out(listText("Skills", loadSkills()));
    case "commands":
      return out(listText("Commands", ctx.commands || loadCommands(), { name: (c) => "/" + c.name }));
    case "mcp":
      return out(mcpText(ctx.ext?.mcpServers || []));
    case "status":
      return out(statusText({
        model: ctx.getActive().spec,
        profile: ctx.profile || "code",
        root: ctx.project?.root || ctx.cwd,
        commands: ctx.project?.commands || [],
        permissions: ctx.permissions ? { mode: ctx.permissions.mode, readOnly: ctx.permissions.readOnly, allow: [...ctx.permissions.allow] } : undefined,
        readOnly: !!ctx.readOnly,
        ...contextStats(ctx.messages),
        usage: ctx.messages.reduce((u, m) => ({ input_tokens: u.input_tokens + (m.usage?.input_tokens || 0), output_tokens: u.output_tokens + (m.usage?.output_tokens || 0) }), { input_tokens: 0, output_tokens: 0 }),
        plan: ctx.plan,
      }));
    case "compact": {
      try {
        ctx.persist?.();
        // Preserve a complete checkpoint before replacing older messages.
        saveSession(ctx.cwd, { id: newSessionId(), model: ctx.getActive().spec, network: ctx.network, messages: ctx.messages, name: "before compaction" });
        const changed = await withInterrupt((signal) => compactContext({ messages: ctx.messages, target: ctx.getActive(), signal }));
        ctx.persist?.();
        out(changed ? t.ok("context compacted") : t.faint("not enough older turns to compact"));
      } catch (err) { out(t.danger(err.message)); }
      return;
    }
    case "plan": {
      if (!arg) return out(t.faint("usage: /plan <task>"));
      try {
        const text = await runWithInterrupt({
          target: ctx.getActive(),
          system: `${ctx.system}\nInvestigate the task using read-only tools. Return a concrete implementation plan with files, steps and verification. Do not implement changes.`,
          messages: [{ role: "user", content: expandMentions(arg, ctx.cwd) }],
          tools: ctx.tools,
          limits: ctx.limits || agentLimits(ctx.config),
          fallbacks: ctx.fallbacks || resolveFallbacks(ctx.config),
          readOnly: true,
          hooks: buildHooks({ askUser: ctx.ask }),
          context: ctx.createContext?.(),
        });
        if (!text?.startsWith("[stopped:")) out(t.ok(`plan saved: ${savePlan(ctx.cwd, { task: arg, text })}`));
      } catch (err) { out(t.danger(err.message)); }
      return;
    }
    case "build": {
      const plan = latestPlan(ctx.cwd);
      if (!plan) return out(t.faint("no saved plan; use /plan <task>"));
      if (ctx.readOnly) return out(t.danger("restart without --read-only to implement the plan"));
      ctx.messages.push({ role: "user", content: `Implement this saved plan, inspect current files first, and verify the changes:\n${plan.text}` });
      try {
        ctx.checkpoint?.reset();
        await runWithInterrupt({
          target: ctx.getActive(),
          system: ctx.system,
          messages: ctx.messages,
          tools: ctx.tools,
          limits: ctx.limits || agentLimits(ctx.config),
          fallbacks: ctx.fallbacks || resolveFallbacks(ctx.config),
          hooks: buildHooks({ approve: ctx.approve, askUser: ctx.ask, onCheckpoint: ctx.persist, checkpoint: ctx.checkpoint, onMutation: (tc) => { ctx.checkpoint?.begin(tc); ctx.checkpoint?.recordProtected(tc); } }),
          context: ctx.createContext?.(),
        });
        printTurnSummary(ctx.checkpoint?.finalize());
      } catch (err) { out(t.danger(err.message)); }
      ctx.persist?.();
      return;
    }
    case "doctor": {
      const ext = ctx.ext || {};
      for (const line of doctorLines(ctx.config, { toolCount: ctx.tools.length, plugins: ext.plugins, mcpServers: ext.mcpServers })) out(line);
      return;
    }
    case "setting":
    case "settings":
      out(t.label("Providers"));
      for (const { line } of providerRows(ctx.config)) out("  " + line);
      out("");
      out("  " + t.faint("active model: ") + t.body(ctx.getActive().spec));
      out("  " + t.faint("config:       ") + configPath());
      return;
    case "config":
      return slashConfig(rest, ctx);
    case "login": {
      if (rest.length > 1) { out(t.danger("usage: /login [provider]; enter the API key only at the prompt")); return; }
      try {
        const result = await providerLogin(ctx.config, rest[0], { ask: ctx.ask, print: out });
        out(result.ok ? t.ok(result.msg) : t.danger(result.msg));
        if (result.ok) ctx.setActive(resolveModel({ cliModel: ctx.getActive().spec, config: ctx.config }));
      } catch (err) { out(t.danger(`login failed: ${err.message}`)); }
      return;
    }
    case "provider":
      return slashProvider(rest, ctx);
    case "session":
      return slashSession(rest, ctx);
    case "help":
      out(helpText(ctx.commands || []));
      return;
    default:
      out(t.danger(`unknown command: /${cmd}`));
  }
}

async function slashModels(ctx) {
  const entries = [];
  const active = ctx.getActive()?.spec;
  const row = (e, indent = "") => {
    entries.push(e);
    const mark = e.spec === active ? t.ok("●") : " ";
    out(`  ${t.faint(String(entries.length).padStart(2))} ${mark} ${indent}${e.line}`);
  };
  out(t.label("Providers"));
  for (const e of providerLines(ctx.config)) row(e);
  const local = await localSections(ctx.config);
  out(t.label("Local models (this machine)") + "  " + machineLine(local.machine));
  for (const section of local.sections) {
    out(`       ${section.header}`);
    for (const e of section.entries) row(e, "  ");
    if (section.hint) out(t.faint(`         ${section.hint}`));
  }
  for (const line of idleLines(local.idle)) out(`     ${line}`);
  out("");
  const ans = (await ctx.ask(t.faint("select # or type provider/model (enter to cancel): "))).trim();
  if (!ans) return;
  const chosen = /^\d+$/.test(ans) ? entries[Number(ans) - 1] : null;
  const spec = chosen ? chosen.spec : ans;
  if (chosen?.addProvider && ensureRuntimeProvider(ctx.config, chosen.addProvider)) {
    out(t.faint(`added local provider ${chosen.addProvider} to ${configPath()}`));
  }
  if (!spec) { out(t.danger(`no such entry: ${ans}`)); return; }
  try {
    const next = resolveModel({ cliModel: spec, config: ctx.config });
    const file = saveConfig({ ...ctx.config, model: next.spec });
    ctx.config.model = next.spec;
    ctx.setActive(next);
    out(t.ok(`switched to ${next.spec}`));
    // Remember the choice, like a normal settings change, so the next start uses it.
    out(t.faint(`saved as default model (${file})`));
    if (process.env.BITCODE_MODEL) out(t.faint("note: BITCODE_MODEL is set and still takes precedence at startup"));
  } catch (err) { out(t.danger(err.message)); }
}

async function slashSubagent(rest, arg, ctx) {
  if (!arg) {
    if (!ctx.agents.length) { out(t.faint(`no agents found in ${agentsDir()}`)); return; }
    for (const a of ctx.agents) out(`  ${t.accent(a.name)}  ${t.faint(a.description || "")}`);
    return;
  }
  const [name, ...promptParts] = rest;
  const persona = name === "--" ? null : findAgent(ctx.agents, name);
  const prompt = promptParts.join(" ");
  if (name !== "--" && !persona) {
    out(t.danger(`unknown agent "${name}"; use /subagent to list personas, or /subagent -- <prompt>`));
    return;
  }
  if (!prompt) { out(t.danger("usage: /subagent [name] <prompt>")); return; }
  out(t.faint(`— delegating to ${persona ? persona.name : "(default)"} —`));
  try {
    ctx.checkpoint?.reset();
    await withInterrupt((signal) => runSubagent({
      agent: persona?.name,
      prompt: expandMentions(prompt, ctx.cwd),
      agents: ctx.agents,
      target: ctx.getActive(),
      system: ctx.system,
      tools: ctx.tools,
      parentContext: { ...(ctx.createContext?.() || {}), runId: undefined },
      approve: ctx.approve,
      signal,
      hooks: buildHooks({ askUser: ctx.ask, checkpoint: ctx.checkpoint, onMutation: (tc) => { ctx.checkpoint?.begin(tc); ctx.checkpoint?.recordProtected(tc); } }),
      limits: ctx.limits || agentLimits(ctx.config),
      fallbacks: ctx.fallbacks || resolveFallbacks(ctx.config),
      readOnly: ctx.readOnly,
    }));
    printTurnSummary(ctx.checkpoint?.finalize());
  } catch (err) { out(t.danger(`error: ${err.message}`)); }
  out(t.faint("— done —"));
}

function slashConfig(rest, ctx) {
  const [sub, key, ...valp] = rest;
  if (sub === "get") {
    if (!key) { out(configPath()); return; }
    const v = configGet(ctx.config, key);
    out(v === undefined ? t.faint("(unset)") : t.body(JSON.stringify(redact(v, key))));
    return;
  }
  if (sub === "set") {
    if (!key || !valp.length) { out(t.danger("usage: /config set <key> <value>")); return; }
    const raw = valp.join(" ");
    let value = raw;
    try { value = JSON.parse(raw); } catch { /* plain string */ }
    try {
      configSet(ctx.config, key, value);
      const file = saveConfig(ctx.config);
      out(t.ok(`set ${key} → ${/key|token|secret|macaroon|password/i.test(key) ? "[redacted]" : raw}`) + t.faint(`  (${file})`));
      if (key !== "model") out(t.faint("Agent limits take effect next turn; restart to reload tool, network, MCP and provider settings."));
      if (key === "model") {
        try {
          ctx.setActive(resolveModel({ config: ctx.config }));
          out(t.faint(`active model: ${ctx.getActive().spec}`));
        } catch (err) { out(t.danger(err.message)); }
      }
    } catch (err) { out(t.danger(`save failed: ${err.message}`)); }
    return;
  }
  out(t.faint("usage: /config get [key] | /config set <key> <value>"));
  out(t.faint(`file: ${configPath()}`));
}

async function slashProvider(rest, ctx) {
  const [sub, name] = rest;
  if (sub === "add") {
    if (!name) { out(t.danger("usage: /provider add <name>")); return; }
    const r = await providerAdd(ctx.config, name);
    out(r.ok ? t.ok(r.msg) : t.danger(r.msg));
    if (r.ok) {
      // re-resolve the active model so a key for the active provider takes effect now
      try { ctx.setActive(resolveModel({ cliModel: ctx.getActive().spec, config: ctx.config })); }
      catch { /* ignore — status is already reflected in config */ }
    }
    return;
  }
  if (sub === "health") {
    for (const [pName, p] of Object.entries(allProviders(ctx.config))) {
      const apiKey = (p.keyEnv ? process.env[p.keyEnv] : undefined) || p.apiKey;
      const { ok, detail } = await providerHealth(p, apiKey);
      out(`  ${t.accent(pName.padEnd(12))} ${ok ? t.ok("● " + detail) : t.danger("● " + detail)}`);
    }
    return;
  }
  if (!sub || sub === "list") {
    for (const { line } of providerRows(ctx.config)) out("  " + line);
    return;
  }
  out(t.danger("usage: /provider add <name> | list | health"));
}

function slashSession(rest, ctx) {
  const [sub, ...more] = rest;
  const cwd = ctx.cwd;
  if (!sub || sub === "list") {
    const list = listSessions(cwd);
    if (!list.length) { out(t.faint("no saved sessions for this directory")); return; }
    for (const s of list) {
      const mark = s.id === ctx.session.id ? t.accent("•") : " ";
      out(`  ${mark} ${t.body(s.id)}  ${t.faint(`${s.messageCount} msg`)}${s.name ? "  " + t.accent(s.name) : ""}${s.model ? "  " + t.faint(s.model) : ""}`);
    }
    return;
  }
  if (sub === "save") {
    if (more.length) ctx.session.name = more.join(" ");
    try {
      saveSession(cwd, { id: ctx.session.id, model: ctx.getActive().spec, network: ctx.network, messages: ctx.messages, name: ctx.session.name, satId: ctx.session.satId });
      out(t.ok(`saved ${ctx.session.id}${ctx.session.name ? ` (${ctx.session.name})` : ""}`));
    } catch (err) { out(t.danger(`save failed: ${err.message}`)); }
    return;
  }
  if (sub === "load") {
    const id = more[0];
    if (!id) { out(t.danger("usage: /session load <id>")); return; }
    try {
      const s = loadSession(cwd, id);
      if (s.network && s.network !== ctx.network) throw new Error("saved session uses a different Bitcoin network");
      ctx.messages.length = 0;
      ctx.messages.push(...s.messages);
      ctx.session.id = s.id;
      ctx.session.name = s.name;
      ctx.session.satId = s.satId;
      out(t.ok(`loaded ${s.id} · ${s.messages.length} messages`));
    } catch (err) { out(t.danger(`load failed: ${err.message}`)); }
    return;
  }
  if (sub === "export") {
    const format = (more[0] || "md").toLowerCase();
    if (format !== "md" && format !== "json") { out(t.danger("usage: /session export [md|json]")); return; }
    try {
      // flush current in-memory state to disk, then serialize it
      saveSession(cwd, { id: ctx.session.id, model: ctx.getActive().spec, network: ctx.network, messages: ctx.messages, name: ctx.session.name, satId: ctx.session.satId });
      const content = exportSession(cwd, ctx.session.id, format);
      const file = path.join(cwd, `bitcode-session-${ctx.session.id}.${format}`);
      writeFileSync(file, content);
      out(t.ok(`exported → ${file}`));
    } catch (err) { out(t.danger(`export failed: ${err.message}`)); }
    return;
  }
  out(t.danger("usage: /session list | save [name] | load <id> | export [md|json]"));
}
