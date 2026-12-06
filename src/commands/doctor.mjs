import { resolveNetwork } from "../bitcoin/network.mjs";
import { allProviders, configPath, resolveModel, saveConfig } from "../config.mjs";
import { dependencyReport, localRecommendationReport, modelReport, sandboxReport } from "../diagnostics.mjs";
import { bestLocalModel, localInventory, runtimeProvider } from "../local-inventory.mjs";
import { describeLocalModel, isLocalProvider, localSetupHint } from "../local-models.mjs";
import { mcpTools } from "../mcp.mjs";
import { loadPlugins } from "../plugins.mjs";
import { providerRows } from "../settings.mjs";
import * as t from "../theme.mjs";
import { registerTool } from "../tools.mjs";
import { VERSION } from "../version.mjs";
import { wavelengthTools } from "../wavelength/tools.mjs";
import { out } from "./runtime.mjs";

const GIB = 1024 ** 3;
const gib = (n) => (n ? `${(n / GIB).toFixed(n < 10 * GIB ? 1 : 0)} GB` : "");
const FIT = { gpu: () => t.ok("GPU"), ram: () => t.ok("RAM"), tight: () => t.accent("tight"), "too-big": () => t.danger("too big"), unknown: () => "" };

// Remote (API) providers: one selectable entry per provider, using its default
// model. Local providers are listed separately with the models they really have.
export function providerLines(config) {
  const providers = allProviders(config);
  return Object.entries(providers).filter(([, p]) => !isLocalProvider(p)).map(([name, p]) => {
    const key = !p.keyEnv
      ? (p.apiKey ? t.ok("saved key ✓") : t.faint("no key"))
      : process.env[p.keyEnv]
        ? `${p.keyEnv} ${t.ok("✓")}`
        : p.apiKey
          ? t.ok("saved key ✓")
          : t.faint(`${p.keyEnv} (unset)`);
    const line =
      `${t.accent(name)}  ${t.faint(`[${p.api}]`)}  ${t.body("default:")} ${p.defaultModel || "-"}  ${key}\n` +
      "  " + t.faint(`  ${p.baseURL}`);
    return { spec: p.defaultModel ? `${name}/${p.defaultModel}` : name, name, line };
  });
}

export function machineLine({ ram, gpus, cpus }) {
  const gpu = gpus.map((g) => `${g.name}${g.vram ? ` ${gib(g.vram)}` : ""}${g.unified ? " shared" : ""}`).join(", ");
  return t.faint(`RAM ${gib(ram.total)} (${gib(ram.available)} free)${gpu ? ` · GPU ${gpu}` : ""} · ${cpus} cores`);
}

// Everything this machine can run, whoever downloaded it: servers on
// well-known ports (configured or merely detected) with a memory-fit badge per
// model, plus models on disk that no server is serving yet.
export async function localSections(config) {
  const inv = await localInventory(config);
  const ramGb = Math.round((inv.machine.ram.total / GIB) * 10) / 10;
  const vramGb = Math.round((Math.max(0, ...inv.machine.gpus.filter((g) => !g.unified).map((g) => g.vram)) / GIB) * 10) / 10;
  const installedModels = inv.servers.flatMap((s) => s.models.map((m) => ({ provider: s.name, id: m.id, size: m.size })));
  const rec = localRecommendationReport({ ramGb, vramGb, installedModels });
  const recSpec = rec.recommended?.installed ? rec.recommended.spec : null;
  // Ollama is always shown (with setup help); other servers only when they
  // answer or the user configured them explicitly.
  const sections = inv.servers.filter((s) => s.running || s.name === "ollama" || config.providers?.[s.name]).map((s) => ({
    header: `${t.accent(s.label || s.name)}  ${t.faint(s.baseURL)}${s.configured ? "" : `  ${t.accent("detected · added on selection")}`}`,
    hint: s.models.length ? null : localSetupHint(s.name, s.running),
    entries: s.models.map((m) => ({
      spec: m.spec,
      addProvider: s.configured ? null : s.name,
      recommended: m.spec === recSpec,
      line: `${t.body(m.spec)}  ${FIT[m.fit]?.() || ""}${m.spec === recSpec ? `  ${t.ok("recommended")}` : ""}  ${t.faint([gib(m.size), describeLocalModel({ ...m, size: 0 })].filter(Boolean).join(" · "))}`,
    })),
  }));
  return { machine: inv.machine, sections, idle: inv.idle, recommendation: rec };
}

export function idleLines(idle) {
  if (!idle.length) return [];
  return [t.label("Downloaded, not served"), ...idle.flatMap((d) => [
    `    ${t.body(d.name)}  ${FIT[d.fit]?.() || ""}  ${t.faint(`${d.runtime} · ${gib(d.size)}`)}`,
    ...(d.hint ? [t.faint(`      serve: ${d.hint}`)] : []),
  ])];
}

// Persist a detected runtime as a local provider so its models resolve.
export function ensureRuntimeProvider(config, name) {
  if (!name || config.providers?.[name]) return false;
  const entry = runtimeProvider(name);
  if (!entry) return false;
  config.providers = { ...(config.providers || {}), [name]: entry };
  saveConfig(config);
  return true;
}

// Load user extensions: plugins (~/.bitcode/plugins/*.mjs) and MCP servers
// (config.mcp). Both register their tools into the shared registry so a later
// buildTools() picks them up. Returns diagnostics for /doctor.
export async function loadExtensions(config, profile = "code") {
  const plugins = await loadPlugins();
  const { tools: mcp, servers: mcpServers } = await mcpTools(config);
  for (const tool of mcp) registerTool(tool);
  if (profile === "bitcoin") {
    const wavelength = await wavelengthTools(config);
    for (const tool of wavelength) registerTool({ ...tool, profile: "bitcoin" });
  }
  return { plugins, mcpServers };
}

// Render the /doctor and `bitcode doctor` diagnostic report as lines.
export function doctorLines(config, { toolCount, plugins = [], mcpServers = [], localRecommendation } = {}) {
  const lines = [];
  lines.push(t.label("bitcode doctor"));
  lines.push(`  version   ${t.body(VERSION)}`);
  lines.push(`  node      ${t.body(process.version)}`);
  lines.push(`  network   ${t.body(resolveNetwork(config).name)}`);
  lines.push(`  config    ${t.faint(configPath())}`);
  const activeModel = modelReport(config);
  if (activeModel.ok) lines.push(`  model     ${t.body(activeModel.spec)} ${t.faint(`(${activeModel.summary})`)}`);
  const rec = localRecommendation ?? activeModel.localRecommendation ?? localRecommendationReport();
  if (rec?.recommended) {
    lines.push(`  local rec ${t.body(rec.recommended.spec)} ${t.faint(`(${rec.tier} · ${rec.recommended.fit} · ${rec.recommended.reason})`)}`);
  }
  lines.push(t.label("Providers"));
  for (const { line } of providerRows(config)) lines.push("  " + line);
  lines.push(t.label("Tools"));
  lines.push("  " + t.body(`${toolCount ?? "?"} available`));
  lines.push(t.label("Plugins"));
  if (!plugins.length) lines.push("  " + t.faint("none"));
  else for (const p of plugins) lines.push("  " + (p.ok ? t.ok(p.name) : t.danger(`${p.name} — ${p.error}`)));
  lines.push(t.label("Dependencies"));
  for (const dep of dependencyReport(config)) {
    lines.push(`  ${dep.path ? t.ok(dep.name) : t.faint(`${dep.name} unavailable`)} — ${dep.path || dep.purpose}`);
  }
  lines.push(t.label("Sandbox"));
  const sandbox = sandboxReport();
  lines.push(`  ${sandbox.available ? t.ok("bwrap") : t.faint("bwrap unavailable")} — ${sandbox.detail}`);
  if (sandbox.hint) lines.push("  " + t.faint(sandbox.hint));
  lines.push(t.label("MCP servers"));
  if (!mcpServers.length) lines.push("  " + t.faint("none"));
  else for (const s of mcpServers) lines.push("  " + (s.ok ? t.ok(`${s.name} (${s.tools} tools)`) : t.danger(`${s.name} — ${s.error}`)));
  return lines;
}

// config.agent.fallback = ["ollama/gpt-oss:20b", …] → resolved targets tried
// in order when the active model's call fails. Unknown specs are skipped.
export function resolveFallbacks(config) {
  const specs = config.agent?.fallback;
  if (!Array.isArray(specs)) return [];
  const outList = [];
  for (const s of specs) {
    try {
      outList.push(resolveModel({ cliModel: s, config }));
    } catch {
      // skip an unresolvable fallback rather than failing startup
    }
  }
  return outList;
}

export async function printModels(config) {
  out(t.label("Providers"));
  for (const { line } of providerLines(config)) out(`  ${line}`);
  out("");
  const local = await localSections(config);
  out(t.label("Local models (this machine)") + "  " + machineLine(local.machine));
  for (const section of local.sections) {
    out(`  ${section.header}`);
    for (const { line } of section.entries) out(`    ${line}`);
    if (section.hint) out(t.faint(`    ${section.hint}`));
  }
  for (const line of idleLines(local.idle)) out(`  ${line}`);
  out("");
  out(t.faint("use:  bitcode -m <provider>/<model>   or pick interactively with /models"));
}

// With no model chosen anywhere (flag, BITCODE_MODEL, config) and no key for
// the built-in fallback, start on a model this machine actually has installed
// instead of failing on a missing API key.
export async function startupModel(opts, config) {
  if (opts.model || process.env.BITCODE_MODEL || config.model) return opts.model;
  const fallback = resolveModel({ config });
  if (fallback.apiKey || isLocalProvider(fallback.provider)) return undefined;
  const spec = bestLocalModel(await localInventory(config), config);
  if (!spec) return undefined;
  const note = t.faint(`no model configured and no ${fallback.providerName} key — using local ${spec} (change with /models)`);
  if (opts.json || opts.prompt) process.stderr.write(note + "\n");
  else out(note);
  return spec;
}
