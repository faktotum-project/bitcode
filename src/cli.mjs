// Command-line interface: argument parsing and dispatch to modular commands.
// Visual styling comes from the design system (brand/) via ./theme.mjs.

import { agentLimits, systemPrompt } from "./agent.mjs";
import { loadAgents } from "./agents.mjs";
import { resolveNetwork } from "./bitcoin/network.mjs";
import { closeCashuDaemons } from "./cashu/mint.mjs";
import { attachCommand } from "./commands/attach.mjs";
import { doctorLines, loadExtensions, printModels, resolveFallbacks, startupModel } from "./commands/doctor.mjs";
import { financeCommand, runFinanceOneShot, walletCommand } from "./commands/finance.mjs";
import { SLASH_COMMANDS, cliHelp, helpText } from "./commands/help.mjs";
import { oneShot } from "./commands/oneshot.mjs";
import { interactive } from "./commands/repl.mjs";
import { out, printData, redact, runWithInterrupt } from "./commands/runtime.mjs";
import { handleSlash } from "./commands/slash.mjs";
import { loadCommands } from "./commands.mjs";
import { allProviders, configPath, loadConfig, resolveModel } from "./config.mjs";
import { contextPrompt, loadSkills } from "./context.mjs";
import { launchDesktop } from "./desktop-launch.mjs";
import { dependencyReport, sandboxReport } from "./diagnostics.mjs";
import { localInventory } from "./local-inventory.mjs";
import { closeMcpConnections } from "./mcp.mjs";
import { bubblewrapAvailable, resolvePermissions } from "./permissions.mjs";
import { closeProcesses } from "./processes.mjs";
import { discoverProject, projectRoot, resolveProfile } from "./project.mjs";
import { createEventBus } from "./runtime/events.mjs";
import { setPreferredLang } from "./sat-states.mjs";
import { startSatsServer } from "./sats/server.mjs";
import { listSessions } from "./session.mjs";
import { providerLogin } from "./settings.mjs";
import * as t from "./theme.mjs";
import { requiresPaymentApproval } from "./tool-effects.mjs";
import { buildTools } from "./tools.mjs";
import { closeInput, question } from "./tui.mjs";
import { VERSION } from "./version.mjs";
import { closeWavelength } from "./wavelength/tools.mjs";

export { requiresPaymentApproval, SLASH_COMMANDS, helpText, runWithInterrupt, handleSlash };

export function parseArgs(argv) {
  const opts = { yolo: false, print: false, sats: false, model: null, prompt: null, command: null, resume: null };
  const positionals = [];
  const value = (i, flag) => { const v = argv[i]; if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "-v" || a === "--version") return { version: true };
    if (a === "--yolo") { opts.yolo = true; opts.permission = "full-auto"; }
    else if (a === "--json") opts.json = true;
    else if (a === "--read-only") opts.readOnly = true;
    else if (a === "--allow-payments") throw new Error("--allow-payments was removed: an unattended run can only prepare payment proposals; a person pays them with bitcode finance execute <id>");
    else if (a === "--finance") opts.finance = true;
    else if (a === "--sats") opts.sats = true;
    else if (a === "--no-session") opts.noSession = true;
    else if (a === "--cwd") opts.cwd = value(++i, a);
    else if (a === "--profile") opts.profile = value(++i, a);
    else if (a === "--permission") opts.permission = value(++i, a);
    else if (a === "--max-steps") {
      opts.maxSteps = Number(value(++i, a));
      if (!Number.isSafeInteger(opts.maxSteps) || opts.maxSteps < 1) throw new Error("--max-steps must be a positive integer");
    } else if (a === "--continue") opts.resume = "latest";
    else if (a === "--resume") opts.resume = argv[i + 1] && !argv[i + 1].startsWith("-") ? argv[++i] : "latest";
    else if (a === "-m" || a === "--model") opts.model = value(++i, a);
    else if (a === "-p" || a === "--print") { opts.print = true; opts.prompt = value(++i, a); }
    else if (a.startsWith("-")) throw new Error(`unknown option: ${a}`);
    else if (!opts.command && !opts.prompt && !positionals.length && ["models", "config", "doctor", "desktop", "attach", "wallet", "finance", "tools", "commands", "skills", "mcp", "provider", "login", "session"].includes(a)) {
      opts.command = a;
      if (a === "wallet") opts.walletSub = argv[++i];
    } else positionals.push(a);
  }
  if (opts.command) opts.commandArgs = positionals;
  else if (!opts.prompt && positionals.length) opts.prompt = positionals.join(" ");
  if (opts.command === "login" && (positionals.length > 1 || opts.json || opts.prompt)) throw new Error("usage: bitcode login [provider]; enter the API key only at the prompt");
  if (opts.json && !opts.prompt && !opts.command) throw new Error("--json requires a one-shot prompt or command");
  if (opts.sats && (opts.prompt || opts.print || opts.command || opts.finance || opts.json)) throw new Error("--sats requires interactive mode; omit one-shot prompts and commands");
  if (opts.noSession && opts.resume) throw new Error("--no-session cannot be combined with --resume or --continue");
  return opts;
}

export async function main(argv) {
  if (argv[0] === "node") { const { nodeCLI } = await import("./node/cli.mjs"); return nodeCLI(argv.slice(1)); }
  const opts = parseArgs(argv);
  if (opts.cwd) process.chdir(opts.cwd);
  if (opts.help) return out(cliHelp());
  if (opts.version) return out(`${t.accent(t.BOLT)}${t.BOLT ? " " : ""}bitcode ${VERSION}`);

  const config = loadConfig();
  setPreferredLang(config.lang);
  const root = projectRoot(process.cwd());
  const project = discoverProject(root);
  const profile = resolveProfile({ cliProfile: opts.profile, config, cwd: root });
  let permissions = resolvePermissions({ config, cliPermission: opts.permission, readOnly: opts.readOnly });
  if (permissions.mode === "full-auto" && !bubblewrapAvailable()) {
    permissions = { ...permissions, mode: "auto-edit", sandbox: false };
    process.stderr.write("bitcode: Bubblewrap is unavailable; full-auto downgraded to auto-edit.\n");
  }

  if (opts.command === "login") {
    const result = await providerLogin(config, opts.commandArgs[0], { print: out });
    out(result.ok ? t.ok(result.msg) : t.danger(result.msg));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (opts.command === "config") return out(configPath());
  if (opts.command === "models") {
    if (!opts.json) return printModels(config);
    const inv = await localInventory(config);
    return printData({
      providers: redact(allProviders(config)),
      machine: inv.machine,
      local: inv.servers.map(({ name, label, baseURL, configured, running, models }) => ({ name, label, baseURL, configured, running, models })),
      idle: inv.idle,
    }, opts);
  }
  if (opts.command === "wallet") return walletCommand(opts.walletSub, config);
  if (opts.command === "desktop") { const r = launchDesktop(); return opts.json ? printData(r, opts) : out(`bitcode: desktop started (${r.executable})`); }
  if (opts.command === "attach") return attachCommand(opts.commandArgs || [], config, opts);
  if (opts.command === "finance") return financeCommand(opts.commandArgs || [], config, opts);
  if (opts.command === "commands") return printData(loadCommands().map(({ name, description }) => ({ name, description })), opts);
  if (opts.command === "skills") return printData(loadSkills(), opts);
  if (opts.command === "session" && ![undefined, "list"].includes(opts.commandArgs?.[0])) {
    throw new Error("use /session in interactive mode for save/load/export, or --resume for one-shot continuation");
  }
  if (opts.command === "session" && opts.json) return printData(listSessions(process.cwd()), opts);
  if (opts.command === "provider" && opts.json && [undefined, "list"].includes(opts.commandArgs?.[0])) return printData(redact(allProviders(config)), opts);
  if (opts.command === "provider" || opts.command === "session") {
    return handleSlash(`/${opts.command} ${(opts.commandArgs || []).join(" ")}`, {
      config, cwd: process.cwd(), session: {}, messages: [], network: resolveNetwork(config).name,
      getActive: () => resolveModel({ config }), setActive: () => {}, ask: question,
    });
  }
  if (["doctor", "tools", "mcp"].includes(opts.command)) {
    const ext = await loadExtensions(config, profile);
    try {
      const tools = buildTools(config, { profile, workspaceRoot: root, sandbox: permissions.sandbox, localOnly: Boolean(config?.localOnly) });
      if (opts.command === "tools") return printData(tools.map(({ name, description, parameters, mutating }) => ({ name, description, parameters, mutating })), opts);
      if (opts.command === "mcp") return printData(ext.mcpServers, opts);
      const lines = doctorLines(config, { toolCount: tools.length, ...ext });
      return opts.json
        ? printData({ version: VERSION, node: process.version, tools: tools.length, dependencies: dependencyReport(config), sandbox: sandboxReport(), ...ext }, opts)
        : lines.forEach(out);
    } finally { await closeMcpConnections(); await closeWavelength(); }
  }

  let target;
  try {
    target = resolveModel({ cliModel: await startupModel(opts, config), config });
  } catch (err) {
    out(t.danger(`config error: ${err.message}`));
    process.exit(1);
  }

  if (opts.finance) return runFinanceOneShot({ target, config, opts, root });

  const ctx = resolveNetwork(config);
  const skills = loadSkills();
  const system = systemPrompt({ profile, network: ctx.name, lightning: !!config.lightning?.lndRestUrl, project })
    + (profile === "rgb" ? "" : "\n\n" + contextPrompt(root, skills));
  const agents = loadAgents();
  const modelRef = { current: target };
  const ext = await loadExtensions(config, profile); // plugins + MCP register their tools first
  const plan = { steps: [] };
  let tools;
  try {
    tools = buildTools(config, { modelRef, agents, system, skills, plan, profile, workspaceRoot: root, sandbox: permissions.sandbox, finance: Boolean(opts.finance), localOnly: Boolean(config?.localOnly) });
  } catch (err) { await closeMcpConnections(); await closeWavelength(); throw err; }

  const limits = agentLimits(config);
  if (opts.maxSteps) limits.maxSteps = opts.maxSteps;
  const fallbacks = resolveFallbacks(config);

  const bus = opts.sats ? createEventBus() : undefined;
  let satsServer;
  try {
    if (opts.prompt) return await oneShot({ target, system, tools, network: ctx.name, prompt: opts.prompt, limits, fallbacks, opts, permissions, root, profile, project });
    if (opts.sats) {
      satsServer = await startSatsServer({ bus, network: ctx.name });
      out(`Sats · open ${satsServer.url}`);
    }
    const commands = loadCommands();
    await interactive({ target, system, tools, network: ctx.name, config, agents, commands, modelRef, resume: opts.resume, ext, readOnly: opts.readOnly, plan, maxStepsOverride: opts.maxSteps, permissions, root, profile, project, bus, noSession: opts.noSession });
  } finally { closeInput(); await satsServer?.close(); await closeProcesses(); await closeCashuDaemons(); await closeMcpConnections(); await closeWavelength(); }
}
