// @ts-check
import { spawnSync } from "node:child_process";

export const PERMISSION_MODES = new Set(["suggest", "auto-edit", "full-auto"]);

/** @param {{ config?: any, cliPermission?: string, readOnly?: boolean }} [options] */
export function resolvePermissions({ config = {}, cliPermission, readOnly = false } = {}) {
  let mode = cliPermission ?? config.permissions?.mode ?? "auto-edit";
  if (!PERMISSION_MODES.has(mode)) throw new Error(`invalid permission mode "${mode}"; use suggest, auto-edit or full-auto`);
  const allow = new Set((Array.isArray(config.permissions?.allow) ? config.permissions.allow : []).map(normalizeCommand).filter(Boolean));
  return { mode, readOnly: !!readOnly, allow, sandbox: mode === "full-auto" };
}

export function normalizeCommand(command) {
  return typeof command === "string" ? command.trim().replace(/\s+/g, " ") : "";
}

// This is intentionally a small grammar. Shell syntax, quoting, expansion and
// redirection are all rejected rather than trying to parse bash safely.
export function isReadOnlyCommand(command) {
  const value = normalizeCommand(command);
  if (!value || /[|&;<>()`$\\\n\r'\"]/.test(value)) return false;
  const parts = value.split(" ");
  const [bin, sub] = parts;
  if (!parts.every(part => /^[A-Za-z0-9_@%+=:,./*?~-]+$/.test(part))) return false;
  if (["pwd", "ls", "cat", "head", "tail", "rg", "grep"].includes(bin)) return true;
  return bin === "git" && ["status", "diff", "log", "show", "branch", "rev-parse", "ls-files"].includes(sub);
}

/** @param {{ tool: any, args?: any, permissions: any }} options */
export function mayAutoApprove({ tool, args = {}, permissions }) {
  if (tool.financial) return false;
  if (permissions.readOnly) return false;
  if (permissions.mode === "full-auto") return true;
  if (permissions.mode === "suggest") return false;
  if (["write_file", "edit_file", "patch"].includes(tool.name)) return true;
  if (["bash", "exec_command"].includes(tool.name)) {
    const command = normalizeCommand(args.command);
    return isReadOnlyCommand(command) || permissions.allow.has(command);
  }
  return false;
}

// An installed bwrap can still be unable to create namespaces (for example
// under Ubuntu's AppArmor userns restriction), so probe the sandbox's own flags.
export function bubblewrapStatus() {
  const probe = spawnSync("bwrap", ["--die-with-parent", "--unshare-net", "--ro-bind", "/", "/", "/bin/true"], { encoding: "utf8", timeout: 5000 });
  if (probe.error) return { available: false, detail: /** @type {NodeJS.ErrnoException} */ (probe.error).code === "ENOENT" ? "bwrap is not installed" : probe.error.message };
  return probe.status === 0 ? { available: true, detail: "namespaces available" } : { available: false, detail: probe.stderr.trim() || `bwrap exited ${probe.status}` };
}
export const bubblewrapAvailable = () => bubblewrapStatus().available;
