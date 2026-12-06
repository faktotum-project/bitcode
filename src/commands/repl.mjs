import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentLimits, systemPrompt } from "../agent.mjs";
import { TurnCheckpoint } from "../checkpoint.mjs";
import { approvalCard, welcomeSats } from "../cli-brand.mjs";
import { expandCommand } from "../commands.mjs";
import { contextPrompt, contextStats, loadSkills } from "../context.mjs";
import { buildUserContent, expandMentionsWithMedia } from "../mentions.mjs";
import { modelCapabilities } from "../model-catalog.mjs";
import { bitcodeHome } from "../paths.mjs";
import { mayAutoApprove } from "../permissions.mjs";
import { discoverProject } from "../project.mjs";
import { createEventBus, createRunContext } from "../runtime/events.mjs";
import { satLang } from "../sat-states.mjs";
import { loadSats } from "../sats.mjs";
import { latestSession, listSessions, loadSession, newSessionId, saveSession } from "../session.mjs";
import { detectCaps } from "../term-caps.mjs";
import * as t from "../theme.mjs";
import { requiresPaymentApproval } from "../tool-effects.mjs";
import { buildTools } from "../tools.mjs";
import { question, readLine, setInputDriver } from "../tui.mjs";
import { createPresenter, fullscreenSupported } from "../tui/presenter.mjs";
import { VERSION } from "../version.mjs";
import { resolveFallbacks } from "./doctor.mjs";
import { SLASH_COMMANDS, buildMenu } from "./help.mjs";
import {
  abortActive,
  banner,
  buildHooks,
  getScreenUi,
  out,
  previewMutation,
  printTurnSummary,
  redact,
  runWithInterrupt,
  setScreenUi,
  toolDiff,
} from "./runtime.mjs";
import { handleSlash } from "./slash.mjs";

// ---- persistent REPL history (~/.bitcode/history) ----

function historyPath() {
  return path.join(bitcodeHome(), "history");
}

function loadHistory() {
  try {
    return readFileSync(historyPath(), "utf8").split("\n").filter(Boolean).slice(-1000);
  } catch {
    return [];
  }
}

function appendHistory(line) {
  try {
    const file = historyPath();
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, line + "\n");
  } catch {
    // history is best-effort; never let it break the REPL
  }
}

function firstUserLine(messages) {
  const first = messages.find((m) => m.role === "user" && typeof m.content === "string");
  return first ? first.content.split("\n")[0].slice(0, 60) : "";
}

// ---- interactive REPL ----

export async function interactive({
  target,
  system,
  tools,
  network,
  config,
  agents,
  commands,
  modelRef,
  resume,
  ext = {},
  plan,
  maxStepsOverride,
  permissions,
  root,
  profile,
  project,
  bus,
  noSession = false,
  readOnly = false,
}) {
  const cwd = root;
  let currentProfile = profile;
  let currentProject = project;
  let currentSystem = system;
  let currentTools = tools;
  const messages = [];
  let active = target;
  const session = { id: newSessionId(), name: null };
  const createContext = () => createRunContext({ bus, sessionId: session.id, cwd: root, satId: session.satId, satPersistence: !noSession });

  if (resume) {
    try {
      const found = resume === "latest" ? latestSession(cwd) : { id: resume };
      if (!found) {
        out(t.faint("no previous session to resume in this directory"));
      } else {
        const s = loadSession(cwd, found.id);
        if (s.network && s.network !== network) throw new Error("saved session uses a different Bitcoin network");
        messages.push(...s.messages);
        session.id = s.id;
        session.name = s.name;
        session.satId = s.satId;
        out(t.faint(`resumed ${s.id} · ${s.messages.length} messages`));
      }
    } catch (err) {
      out(t.danger(`could not resume: ${err.message}`));
    }
  }

  const menu = buildMenu(commands);
  const history = loadHistory();
  const caps = detectCaps();
  const fullscreen = fullscreenSupported(caps);
  if (fullscreen) {
    bus ??= createEventBus();
    const ui = createPresenter({
      caps,
      lang: satLang(),
      cwd,
      history,
      commands: [...SLASH_COMMANDS, ...commands.map((c) => ({ name: c.name, hint: c.description || "custom command", args: true, group: "Custom" }))],
      listSessions: () => listSessions(cwd),
      status: () => ({
        model: active.spec,
        profile: currentProfile,
        network,
        permission: permissions.mode,
        satId: session.satId,
        sessionName: session.name || firstUserLine(messages),
        plan: plan?.steps || [],
        mcp: ext.mcpServers || [],
        estimatedTokens: contextStats(messages).estimated_tokens,
        version: VERSION,
      }),
    });
    setScreenUi(ui);
    ui.onInterrupt(() => abortActive());
    setInputDriver(ui);
    ui.start();
  } else {
    out("");
    await banner(active.spec, network, { animate: true });
    out("  " + t.faint(cwd));
    out("  " + (caps.level === "text" ? t.stageLegend() : welcomeSats(loadSats())));
    out("");
    out(t.faint("type a request, or /help for commands. Ctrl+D to quit."));
    out("");
  }

  const checkpoint = new TurnCheckpoint(root);
  // "Always" answers last for this session only and never cover payments.
  const sessionAllowed = new Set();
  const approve = async (tc, tool, { signal } = {}) => {
    if (!requiresPaymentApproval(tool) && mayAutoApprove({ tool, args: tc.args, permissions })) return true;
    const screenUi = getScreenUi();
    if (screenUi) {
      const financial = requiresPaymentApproval(tool);
      if (!financial && sessionAllowed.has(tool.name)) return true;
      const diff = ["write_file", "edit_file", "patch"].includes(tool.name) ? toolDiff(tc) : "";
      const choice = await screenUi.approve({
        tool: tool.name,
        sat: session.satId,
        financial,
        readback: tool.readback?.(tc.args || {}),
        diff,
        args: diff ? {} : redact(tc.args || {}),
      });
      if (choice === "always" && !financial) sessionAllowed.add(tool.name);
      return choice !== "deny";
    }
    if (["write_file", "edit_file", "patch"].includes(tool.name)) out(previewMutation(tc));
    out(approvalCard({ satId: session.satId, tool: tool.name, financial: requiresPaymentApproval(tool), lang: satLang() }, detectCaps()));
    if (tool.readback) out("  " + t.bold(tool.readback(tc.args || {})));
    out(t.faint(JSON.stringify(tc.args || {}, null, 2)));
    const ans = await question("  " + t.accent("approve") + " " + t.bold(tool.name) + ` on ${network} (y/N) `, { signal });
    return /^y(es)?$/i.test(ans.trim());
  };

  const persist = () => {
    if (noSession) return;
    try {
      saveSession(cwd, { id: session.id, model: active.spec, network, messages, name: session.name, satId: session.satId });
    } catch (err) {
      out(t.danger(`session save failed: ${err.message}`));
    }
  };

  while (true) {
    const screenUi = getScreenUi();
    let line;
    if (screenUi) {
      const entry = await screenUi.readInput();
      line = entry.line;
      if (line != null) { appendHistory(entry.typed); screenUi.user(entry.typed); }
    } else line = await readLine({ prompt: t.accent("› "), menu, history });
    if (line == null) break; // Ctrl+D, or Ctrl+C on an empty line
    let input = line.trim();
    if (!input) continue;
    if (!screenUi) {
      history.push(input);
      appendHistory(input);
    }

    if (input.startsWith("/")) {
      const [cmd, ...rest] = input.slice(1).split(/\s+/);
      const custom = commands.find((c) => c.name === cmd);
      if (custom) {
        input = expandCommand(custom, rest.join(" "));
      } else {
        const stop = await handleSlash(input, {
          messages,
          config,
          agents,
          commands,
          ask: question,
          system: currentSystem,
          tools: currentTools,
          cwd,
          network,
          session,
          ext,
          limits: { ...agentLimits(config), ...(maxStepsOverride ? { maxSteps: maxStepsOverride } : {}) },
          fallbacks: resolveFallbacks(config),
          approve,
          readOnly,
          plan,
          persist,
          createContext,
          getActive: () => active,
          profile: currentProfile,
          project: currentProject,
          permissions,
          checkpoint,
          setProfile: (next) => {
            currentProfile = next;
            config.profile = next;
            currentProject = discoverProject(root);
            currentSystem = systemPrompt({ profile: next, network, lightning: !!config.lightning?.lndRestUrl, project: currentProject })
              + (next === "rgb" ? "" : "\n\n" + contextPrompt(root, loadSkills(root)));
            currentTools = buildTools(config, { modelRef, agents, system: currentSystem, skills: loadSkills(root), plan, profile: next, workspaceRoot: root, sandbox: permissions.sandbox, localOnly: Boolean(config?.localOnly) });
          },
          setActive: (x) => {
            active = x;
            modelRef.current = x;
          },
        });
        if (stop === "exit") break;
        continue;
      }
    }

    checkpoint.reset();
    let userContent;
    try {
      const { text: userText, images: userImages } = expandMentionsWithMedia(input, cwd);
      if (userImages.length) {
        const modelCaps = modelCapabilities(active?.providerName, active?.model, { provider: active?.provider });
        if (!modelCaps.images) throw new Error(`model ${active?.spec || active?.model || "active"} does not support image input`);
      }
      userContent = buildUserContent(userText, userImages);
    } catch (err) {
      out(t.danger(`error: ${err.message}`));
      continue;
    }
    messages.push({ role: "user", content: userContent });
    try {
      await runWithInterrupt({
        target: active,
        system: currentSystem,
        messages,
        tools: currentTools,
        hooks: buildHooks({ approve, askUser: question, onCheckpoint: persist, checkpoint, onMutation: (tc) => { checkpoint.begin(tc); checkpoint.recordProtected(tc); } }),
        limits: { ...agentLimits(config), ...(maxStepsOverride ? { maxSteps: maxStepsOverride } : {}) },
        fallbacks: resolveFallbacks(config),
        readOnly,
        context: createContext(),
      });
    } catch (err) {
      out(t.danger(`error: ${err.message}`));
    }
    printTurnSummary(checkpoint.finalize());
    persist(); // auto-save after every completed turn
  }

  persist();
  const screenUi = getScreenUi();
  if (screenUi) {
    screenUi.stop();
    setScreenUi(null);
    setInputDriver(null);
    if (!noSession && messages.length) out(`${t.accent("●")} ${t.faint(`session ${session.id} saved · resume with bitcode --continue`)}`);
    return;
  }
  out(t.faint(`${t.BOLT ? `\n${t.accent(t.BOLT)} ` : "\n"}bye`));
}
