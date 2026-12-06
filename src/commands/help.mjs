import { configPath } from "../config.mjs";
import * as t from "../theme.mjs";
import { getScreenUi } from "./runtime.mjs";

// ---- slash-command dropdown (feeds tui.readLine's `menu`) ----

export const SLASH_COMMANDS = [
  { name: "help", hint: "show commands", group: "Session" },
  { name: "plan", hint: "investigate a task with read-only tools and save a plan", args: true, group: "Work" },
  { name: "build", hint: "execute the most recently saved plan", group: "Work" },
  { name: "diff", hint: "show changes from the latest agent turn", group: "Work" },
  { name: "undo", hint: "restore the latest agent turn when safe", group: "Work" },
  { name: "subagent", hint: "delegate a prompt to a persona", args: true, group: "Work" },
  { name: "compact", hint: "summarize older context, keeping recent turns", group: "Session" },
  { name: "status", hint: "context size, token usage and task progress", group: "Session" },
  { name: "session", hint: "save · load · list · export", args: true, optional: true, group: "Session" },
  { name: "reset", hint: "clear conversation history", group: "Session" },
  { name: "model", hint: "show or switch the active model", args: true, optional: true, group: "Model" },
  { name: "models", hint: "pick a provider or an installed local model", group: "Model" },
  { name: "login", hint: "configure a provider with a masked API key", args: true, optional: true, group: "Model" },
  { name: "provider", hint: "add an API key · list providers", args: true, optional: true, group: "Model" },
  { name: "setting", hint: "provider status & active model", group: "Model" },
  { name: "config", hint: "get · set config values", args: true, optional: true, group: "Model" },
  { name: "sats", hint: "list persistent Sats", group: "Sats" },
  { name: "sat", hint: "select · info · workspace", args: true, optional: true, group: "Sats" },
  { name: "profile", hint: "show or switch code/bitcoin/rgb profile", args: true, optional: true, group: "Tools" },
  { name: "tools", hint: "list available tools", group: "Tools" },
  { name: "skills", hint: "list local skills", group: "Tools" },
  { name: "mcp", hint: "show MCP connections", group: "Tools" },
  { name: "commands", hint: "list bundled and custom commands", group: "Tools" },
  { name: "doctor", hint: "config, provider, tools & plugin diagnostics", group: "Tools" },
  { name: "exit", hint: "leave", group: "Session" },
];

export const COMMAND_GROUPS = ["Work", "Session", "Model", "Sats", "Tools"];

// menu(buf) → rows while typing a bare "/command" (hidden once an argument
// starts). No-arg commands submit on Enter; the rest complete with a trailing
// space so you can type their argument.
export function buildMenu(commands) {
  const all = [
    ...SLASH_COMMANDS,
    ...commands.map((c) => ({ name: c.name, hint: c.description || "custom command", args: true })),
  ];
  return (buf) => {
    if (!buf.startsWith("/") || /\s/.test(buf)) return null;
    const q = buf.slice(1).toLowerCase();
    const rows = all.filter((c) => c.name.toLowerCase().startsWith(q));
    if (!rows.length) return null;
    return rows.map((c) => ({
      label: "/" + c.name,
      hint: c.hint,
      insert: c.args ? `/${c.name} ` : `/${c.name}`,
      submit: !c.args,
    }));
  };
}

export function cliHelp() {
  return `${t.accent(t.BOLT)}${t.BOLT ? " " : ""}${t.bold("bitcode")} — minimal multi-provider terminal coding agent

Usage:
  bitcode [options]                  start interactive session
  bitcode [options] "<prompt>"       one-shot: run a single request and exit
  bitcode -p "<prompt>"              same as above (explicit)
  bitcode models                     list providers and the models installed locally
  bitcode login [provider]            choose a provider and save a masked API key
  bitcode node <install|connect|adopt|status|doctor|list|commands>  manage local nodes
  bitcode tools|commands|skills       inspect available capabilities (supports --json)
  bitcode provider list|health        inspect provider configuration/connectivity
  bitcode session list                list saved sessions
  bitcode mcp                         inspect MCP connections
  bitcode config                     print the config file path
  bitcode doctor                     print a diagnostics report
  bitcode desktop                    open the bitcode desktop app, if installed
  bitcode attach [list|<session-id>] attach to an active desktop session
  bitcode wallet seed                reveal the wallet's mnemonic (human only)
  bitcode wallet import              restore a wallet from a recovery phrase (human only)
  bitcode finance status             show protected signet/testnet proposals
  bitcode finance policy <payment> <daily> <fee> <reserve>  set limits in sats
  bitcode finance prepare <address> <sats> [sat/vB]         prepare a proposal
  bitcode finance execute <id>      review and approve one exact proposal
  bitcode finance reconcile <id>    check transaction status
  bitcode finance recover <id>      mark an interrupted execution for review
  bitcode finance unlock            clear a lock left by a dead process
  bitcode --finance -m <local/model> -p "..."  local proposal assistant

Options:
  -m, --model <provider>/<model>     model to use (e.g. ollama/gpt-oss:20b,
                                     anthropic/claude-sonnet-4-6). Defaults to
                                     BITCODE_MODEL, config "model", or a built-in.
  -p, --print <prompt>               one-shot mode (auto-approves tools)
      --resume [id]                  resume a saved session (latest if no id)
      --continue                     resume the most recent session
      --cwd <path>                   run in this working directory
      --profile <code|bitcoin|rgb>   choose coding, Bitcoin or RGB wallet profile
      --permission <mode>            suggest | auto-edit | full-auto
      --read-only                    expose only read-only tools
      --json                         one-shot JSON result (answer, usage, events)
      --max-steps <n>                bound the number of model rounds
      --finance                      local, restricted proposal-only assistant
      --sats                         local Sats observer (interactive only)
      --no-session                   disable automatic transcript saving
      --yolo                         alias for --permission full-auto (payments still ask)
  -h, --help                         show this help
  -v, --version                      show version

Interactive slash commands:
  /help                show commands
  /plan <task>         investigate with read-only tools and save a plan
  /build               execute the latest saved plan
  /compact             summarize older context
  /status              context and token usage
  /profile [code|bitcoin|rgb]  show or switch tool profile
  /diff /undo           inspect or safely restore the latest agent turn
  /skills /mcp /commands  inspect extensions and commands
  /model [spec]        show or switch the active model
  /models              pick a provider or locally installed model (saved as default)
  /setting             provider key status + active model + config path
  /config <sub>        get [key] · set <key> <value>  (persisted, chmod 600)
  /provider <sub>      add <name> (masked key entry) · list · health
  /login [provider]    choose a provider and save a masked API key
  /session <sub>       save [name] · load <id> · list · export [md|json]
  /sats                list persistent Sats
  /sat <name>          select Node, Script, Hash or Merkle (/reset exits)
  /sat info <name>     inspect identity, permissions and project history
  /sat workspace <name>  show the persistent Sat Workspace
  /tools               list available tools
  /reset               clear conversation history
  /exit, /quit         leave

Custom commands: any ~/.bitcode/commands/<name>.md becomes its own /<name>.

Config: ${configPath()}
`;
}

export function helpText(custom = []) {
  const width = Math.max(...SLASH_COMMANDS.map((c) => c.name.length)) + 3;
  const lines = [];
  for (const group of COMMAND_GROUPS) {
    lines.push(t.label(group));
    for (const c of SLASH_COMMANDS.filter((x) => x.group === group)) {
      lines.push(`  ${t.accent(("/" + c.name).padEnd(width))}${t.muted(c.hint)}`);
    }
  }
  if (custom.length) lines.push(t.label("Custom"), "  " + custom.map((c) => t.accent("/" + c.name)).join("  "));
  if (getScreenUi()) {
    lines.push("", t.faint("Keys: tab build ⇄ plan · ctrl+p commands · ctrl+l sessions · ctrl+b sidebar · ctrl+o expand · esc esc interrupt · @ attach a file"));
  }
  return lines.join("\n");
}
