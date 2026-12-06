import { accessSync, constants, readFileSync } from "node:fs";
import path from "node:path";
import { cdkCliPath } from "./cashu/wallet.mjs";
import { wavedBinPath, wavecliBinPath } from "./wavelength/daemon.mjs";
import { bubblewrapStatus } from "./permissions.mjs";
import { resolveModel } from "./config.mjs";
import { isLocalProvider } from "./local-models.mjs";
import { recommendLocalModel } from "./local-evals.mjs";
import { formatModelCapabilities, modelCapabilities } from "./model-catalog.mjs";

export function executable(command) {
  const candidates = command.includes(path.sep) ? [command] : (process.env.PATH || "").split(path.delimiter).map(dir => path.join(dir, command));
  for (const file of candidates) { try { accessSync(file, constants.X_OK); return file; } catch { /* next */ } }
  return null;
}
export function dependencyReport(config = {}) {
  return [
    { name: "git", path: executable("git"), purpose: "Git tools" },
    { name: "bash", path: executable("/bin/bash"), purpose: "Shell tools on POSIX" },
    { name: "cdk-cli", path: executable(config.cashu?.cliPath || cdkCliPath()), purpose: "Cashu wallet; npm run build:cdk" },
    { name: "wavecli", path: executable(wavecliBinPath()), purpose: "Wavelength MCP; npm run build:wavelength" },
    { name: "waved", path: executable(wavedBinPath()), purpose: "Wavelength daemon; npm run build:wavelength" },
  ];
}

// Hardware-tiered local model recommendation for `bitcode doctor`.
export function localRecommendationReport({ ramGb, vramGb, installedModels, evalResults } = {}) {
  const rec = recommendLocalModel({ ramGb, vramGb, installedModels, evalResults });
  return {
    tier: rec.tier,
    ramGb: rec.ramGb,
    vramGb: rec.vramGb,
    recommended: rec.recommended,
    candidates: rec.candidates,
    summary: rec.recommended
      ? `${rec.recommended.spec} (${rec.recommended.tier}, ${rec.recommended.fit})`
      : `none fitting (${rec.tier})`,
  };
}

// Active model context window and capabilities for `bitcode doctor`.
export function modelReport(config = {}, { cliModel, liveMeta, ramGb, vramGb, installedModels } = {}) {
  const localRecommendation = localRecommendationReport({ ramGb, vramGb, installedModels });
  try {
    const target = resolveModel({ cliModel, config });
    const capabilities = modelCapabilities(target.providerName, target.model, { provider: target.provider, liveMeta });
    return {
      ok: true,
      spec: target.spec,
      provider: target.providerName,
      model: target.model,
      api: target.provider.api,
      local: isLocalProvider(target.provider),
      contextWindow: capabilities.contextWindow,
      maxOutputTokens: capabilities.maxOutputTokens,
      capabilities,
      summary: formatModelCapabilities(capabilities),
      localRecommendation,
    };
  } catch (err) {
    const spec = cliModel || process.env.BITCODE_MODEL || config.model || null;
    return {
      ok: false,
      spec,
      error: err.message,
      contextWindow: null,
      maxOutputTokens: null,
      capabilities: null,
      summary: "",
      localRecommendation,
    };
  }
}

// Linux sandbox readiness for full-auto and the desktop worker. The sysctl only
// explains a failed probe; an AppArmor profile for bwrap can still allow it.
export function sandboxReport() {
  if (process.platform !== "linux") return { available: false, detail: "Bubblewrap sandbox is Linux-only" };
  const status = bubblewrapStatus();
  if (status.available) return status;
  let restricted = null;
  try { restricted = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"; } catch { /* sysctl absent */ }
  return restricted ? { ...status, hint: "AppArmor restricts unprivileged user namespaces; install your distribution's bwrap AppArmor profile" } : status;
}
