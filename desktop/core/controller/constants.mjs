import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { normalizeCommand } from '../../../src/permissions.mjs';
import { hash } from '../primitives.mjs';

export const MODES = ['manual', 'assisted', 'unattended'];
export const SATS = ['node', 'script', 'hash', 'merkle'];
export const RETENTION_MS = 30 * 24 * 3600_000;
export const BURN_WORD = 'burnall';
export const DEFAULT_SETTINGS = {
  v: 1, lang: 'en', theme: 'dark', maxActive: 3, maxLocal: 1, model: null, satModels: {},
  localOnly: false, notifyRuns: true, notifyApprovals: true, snippets: [], transcriptionModel: null, remoteMode: 'off',
};
export const DEFAULT_POLICY = { version: 1, commands: [], network: { destinations: [] } };
export const TTL = {
  patch: 900_000, command: 900_000, tool: 900_000, network: 300_000,
  egress: 300_000, policy: 300_000, integrate: 900_000, payment: 300_000,
};
export const PROFILES = ['code', 'rgb'];
export const HUMAN = /^(ui:\d+|tray)$/;
// LAN access may only send plain chat messages; approvals and every other human-only action stay on the desktop.
export const REMOTE_METHODS = new Set(['chat.submit']);
// CLI attach may inspect sessions and forward plain chat prompts; human-only approvals and financial operations stay on the desktop.
export const ATTACH_METHODS = new Set(['chat.submit', 'session.list', 'session.open']);
// Slash commands available in the desktop chat. `run` = handled here, `ui` =
// handled by the renderer (panels, pickers), `cli` = CLI-only for now and
// listed so the catalogue matches the project, never silently dropped.
export const BUILTIN_COMMANDS = [
  { name: 'help', hint: 'show commands', scope: 'run' },
  { name: 'plan', hint: 'investigate a task with read-only tools and save a plan', args: true, scope: 'run' },
  { name: 'build', hint: 'execute the most recently saved plan', scope: 'run' },
  { name: 'model', hint: 'show or switch the model of this chat', args: true, scope: 'run' },
  { name: 'models', hint: 'pick a provider or an installed local model', scope: 'ui' },
  { name: 'status', hint: 'model, mode, Sat, tokens and latest plan', scope: 'run' },
  { name: 'commands', hint: 'list bundled and custom commands', scope: 'run' },
  { name: 'sats', hint: 'list persistent Sats', scope: 'run' },
  { name: 'sat', hint: 'select · info · workspace', args: true, scope: 'run' },
  { name: 'mode', hint: 'manual · assisted · unattended', args: true, scope: 'run' },
  { name: 'approve', hint: 'approve a pending request by id', args: true, scope: 'run' },
  { name: 'deny', hint: 'deny a pending request by id', args: true, scope: 'run' },
  { name: 'pending', hint: 'list pending requests', scope: 'run' },
  { name: 'cancel', hint: 'stop the active run', scope: 'run' },
  { name: 'diff', hint: 'show project changes', scope: 'ui' },
  { name: 'new', hint: 'start a new chat', scope: 'ui' },
  { name: 'reset', hint: 'start a new chat', scope: 'ui' },
  { name: 'export', hint: 'export this chat as Markdown', scope: 'ui' },
  { name: 'tools', hint: 'list tools available to the agent', scope: 'run' },
  { name: 'settings', hint: 'providers, keys and defaults', scope: 'ui' },
  { name: 'setting', hint: 'provider status & active model', scope: 'ui' },
  { name: 'config', hint: 'get · set config values', scope: 'ui' },
  { name: 'login', hint: 'configure a provider API key', scope: 'ui' },
  { name: 'provider', hint: 'add an API key · list providers', scope: 'ui' },
  { name: 'doctor', hint: 'diagnostics', scope: 'ui' },
  { name: 'compact', hint: 'summarize older context', scope: 'cli' },
  { name: 'undo', hint: 'restore the latest agent turn', scope: 'cli' },
  { name: 'profile', hint: 'code · rgb (RGB wallet on a test node)', args: true, scope: 'run' },
  { name: 'skills', hint: 'list local skills', scope: 'cli' },
  { name: 'mcp', hint: 'show MCP connections', scope: 'cli' },
  { name: 'subagent', hint: 'run a custom subagent persona', scope: 'cli' },
  { name: 'session', hint: 'save · load · list · export', scope: 'cli' },
];
// Custom commands in these namespaces drive wallet/node tools, which the
// sandboxed coding worker does not have until the D4 finance service exists.
export const FINANCIAL_NAMESPACES = /^(btc|cashu|liquid|ln|wl):/;
export const DESKTOP_TOOLS = ['read_file', 'list_dir', 'write_file', 'edit_file', 'bash', 'network_fetch', 'todo_write', 'subagent'];
export const PLAN_SYSTEM = 'Investigate the task using read-only tools. Return a concrete implementation plan with files, steps and verification. Do not implement changes.';

export const HUMAN_METHODS = [
  'project.close', 'models.addLocalProvider', 'approval.resolve', 'mode.set', 'policy.propose', 'settings.set',
  'chat.submit', 'worktree.integrate', 'worktree.discard', 'git.init', 'session.delete', 'session.deleteMany',
  'run.start', 'notes.set', 'session.fork', 'session.move', 'session.rename.ai', 'session.compact',
  'git.checkout', 'git.stash', 'git.remote', 'review.walkthrough', 'schedule.save', 'schedule.delete',
  'schedule.runNow', 'mcp.add', 'mcp.remove', 'run.revert', 'audio.transcribe', 'remote.advice',
];

export const projectIdFor = root => `p_${hash(realpathSync(root)).slice(0, 16)}`;

export const fileVersion = file => {
  if (!existsSync(file)) return null;
  const st = lstatSync(file);
  return st.isSymbolicLink() ? `link:${readlinkSync(file)}` : hash(readFileSync(file));
};

export const commandArgv = command => {
  const c = normalizeCommand(command);
  return !c || /[|&;<>()`$\\\n\r'"*?~{}[\]]/.test(c) ? null : c.split(' ');
};

export const matchesPolicy = (policy, argv) => !!argv && policy.commands.some(r =>
  r.argv ? r.argv.length === argv.length && r.argv.every((a, i) => a === argv[i]) : r.argvPrefix?.every((a, i) => a === argv[i]));
