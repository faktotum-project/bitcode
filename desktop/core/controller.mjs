// Desktop controller: sole owner of projects, sessions, runs, queue, leases,
// approvals and policy. The UI and the tray reach it only through invoke();
// sandboxed workers reach it only through their own request channel and can
// ask for approvals, never resolve them (D0 contracts §3–§9).
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { callModel } from '../../src/providers.mjs';
import { loadConfig } from '../../src/config.mjs';
import { loadSats } from '../../src/sats.mjs';
import { closeMcpConnections } from '../../src/mcp.mjs';
import { VERSION } from '../../src/version.mjs';
import { Redactor, Semaphore, atomicJSON, fail, loadJSON } from './primitives.mjs';
import { attachSocketPath, startAttachServer } from './attach.mjs';
import { checkForUpdate, verifyReleaseArtifact } from './updater.mjs';
import { createNodes } from './nodes.mjs';
import { createFinance } from './finance.mjs';
import { createRgb } from './rgb.mjs';
import {
  ATTACH_METHODS, BUILTIN_COMMANDS, BURN_WORD, DEFAULT_SETTINGS, HUMAN, HUMAN_METHODS,
  MODES, PROFILES, REMOTE_METHODS, fileVersion, projectIdFor,
} from './controller/constants.mjs';
import { createApprovalsArea } from './controller/approvals.mjs';
import { createModels } from './controller/models.mjs';
import { createSessions } from './controller/sessions.mjs';
import { createRuns } from './controller/runs.mjs';
import { createProjects } from './controller/projects.mjs';

export { MODES, BURN_WORD, PROFILES, BUILTIN_COMMANDS, projectIdFor, fileVersion };

/** Create the Desktop controller coordinating projects, sessions, runs, approvals, and finance. */
export function createController({
  home, appDir, agents = [], emit = () => {}, sandbox = { available: false }, spawnWorker,
  callModelImpl = callModel, config: configOverride, inventoryHome, financeFetch, githubFetch = fetch,
  transcribeFetch = fetch, modelsFetch = fetch, rgbFetch, rgbMcpTools, rgbWdkAccount, rgbHome, rgbKaleido,
  releasePublicKeyPem, secrets = { get: () => undefined }, now = Date.now,
} = {}) {
  const listeners = new Set();
  const dispatch = (channel, payload) => {
    emit(channel, payload);
    for (const fn of listeners) {
      try { fn(channel, payload); } catch {}
    }
  };
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const nodes = createNodes({ home, emit: dispatch });
  const dir = path.join(home, 'desktop');
  const sats = loadSats(appDir && existsSync(path.join(appDir, 'sats')) ? { directory: path.join(appDir, 'sats') } : {});
  const files = {
    settings: path.join(dir, 'settings.json'), projects: path.join(dir, 'projects.json'),
    sessions: path.join(dir, 'sessions.json'), worktrees: path.join(dir, 'worktrees.json'),
    log: path.join(dir, 'approvals.jsonl'), usage: path.join(dir, 'usage.jsonl'), schedules: path.join(dir, 'schedules.json'),
  };
  const settings = { ...DEFAULT_SETTINGS, ...loadJSON(files.settings, {}) };
  const projects = new Map(loadJSON(files.projects, []).filter(p => existsSync(p.root)).map(p => [p.projectId, p]));
  const sessions = new Map(Object.entries(loadJSON(files.sessions, {})));
  const worktrees = new Map(Object.entries(loadJSON(files.worktrees, {})));
  const runs = new Map(), leases = new Map(), projectLocks = new Map(), policies = new Map();
  const queue = new Semaphore(settings.maxActive), local = new Semaphore(settings.maxLocal);
  const redactor = new Redactor();
  const config = () => configOverride || loadConfig();

  const saveMeta = () => {
    atomicJSON(files.sessions, Object.fromEntries([...sessions].map(([k, { messages, ...meta }]) => [k, meta])));
    atomicJSON(files.projects, [...projects.values()]);
    atomicJSON(files.worktrees, Object.fromEntries(worktrees));
  };
  const log = entry => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(files.log, JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + '\n', { mode: 0o600 });
  };
  const project = id => projects.get(id) || (() => { throw fail('NOT_FOUND', 'Unknown project'); })();
  const session = id => sessions.get(id) || (() => { throw fail('NOT_FOUND', 'Unknown session'); })();
  const run = id => runs.get(id) || (() => { throw fail('NOT_FOUND', 'Unknown run'); })();
  const lockFor = root => { if (!projectLocks.has(root)) projectLocks.set(root, new Semaphore(1)); return projectLocks.get(root); };
  const sessionEvent = (sessionId, type, data) => dispatch('session', { sessionId, type, data });

  const rgb = createRgb({ config, fetchImpl: rgbFetch, mcpToolsImpl: rgbMcpTools, wdkAccountImpl: rgbWdkAccount, kaleidoHome: rgbHome, kaleidoBin: rgbKaleido, financeRoot: path.join(home, 'desktop'), emit: dispatch });
  const finance = createFinance({ home, emit: dispatch, configImpl: configOverride ? () => configOverride : undefined, saveConfigImpl: configOverride ? () => {} : undefined, fetchImpl: financeFetch, rgb });

  const ctx = {
    home, appDir, dir, files, agents, emit: dispatch, sandbox, spawnWorker, callModelImpl, configOverride, inventoryHome,
    githubFetch, transcribeFetch, modelsFetch, secrets, now, sats, nodes, rgb, finance,
    settings, projects, sessions, worktrees, runs, leases, projectLocks, policies, queue, local, redactor,
    config, saveMeta, log, project, session, run, lockFor, sessionEvent,
  };
  const approvalsArea = createApprovalsArea(ctx); Object.assign(ctx, approvalsArea);
  const modelsArea = createModels(ctx); Object.assign(ctx, modelsArea);
  const sessionsArea = createSessions(ctx); Object.assign(ctx, sessionsArea);
  const runsArea = createRuns(ctx); Object.assign(ctx, runsArea);
  const projectsArea = createProjects(ctx);

  const human = ['node.execute', 'updater.verify', ...finance.human, ...HUMAN_METHODS];
  const methods = {
    ...nodes.methods,
    ...finance.methods,
    'updater.check': params => checkForUpdate({
      currentVersion: VERSION, repo: params.repo, arch: params.arch || process.arch,
      format: params.format || 'deb', fetchImpl: githubFetch, publicKeyPem: params.publicKeyPem || releasePublicKeyPem,
    }),
    'updater.verify': params => verifyReleaseArtifact({
      ...params, publicKeyPem: params.publicKeyPem || releasePublicKeyPem,
    }),
    'rgb.overview': () => rgb.overview(),
    'rgb.nodes': () => rgb.nodes(),
    'rgb.fix': params => rgb.fix(params),
    'app.status': () => ({
      sandbox, settings, defaultModel: ctx.describeModel(ctx.defaultSpec()),
      runs: [...runs.values()].map(ctx.publicRun), pending: ctx.approvals.list(), projects: [...projects.values()],
    }),
    ...approvalsArea.methods,
    ...modelsArea.methods,
    ...sessionsArea.methods,
    ...runsArea.methods,
    ...projectsArea.methods,
  };

  async function invoke(method, params = {}, origin) {
    const fn = methods[method];
    if (!fn) throw fail('NOT_FOUND', `Unknown method ${method}`);
    if (origin === 'remote' || origin === 'attach') {
      const allowed = origin === 'remote' ? REMOTE_METHODS : ATTACH_METHODS;
      if (!allowed.has(method)) throw fail('FORBIDDEN_ORIGIN');
      if (method === 'chat.submit' && String(params?.text || '').trim().startsWith('/')) {
        throw fail('FORBIDDEN_ORIGIN', `Commands are not available from ${origin === 'remote' ? 'LAN access' : 'attach'}`);
      }
    } else if (human.includes(method) && !HUMAN.test(origin || '')) throw fail('FORBIDDEN_ORIGIN');
    if (params === null || typeof params !== 'object' || Array.isArray(params)) throw fail('INVALID_PARAMS');
    if (JSON.stringify(params).length > ({ 'buffer.save': 16, 'audio.transcribe': 12 }[method] || 1) * 1024 * 1024) {
      throw fail('INVALID_PARAMS', 'Payload too large');
    }
    return fn(params, origin);
  }
  ctx.invoke = invoke;

  ctx.prune();
  if (!configOverride) ctx.refreshAutoLocal();
  const timer = setInterval(ctx.prune, 3600_000); timer.unref?.();
  const scheduleTimer = setInterval(ctx.tickSchedules, 30_000); scheduleTimer.unref?.();

  let attachHandle = null, attachStarting = null;
  const startAttach = async (opts = {}) => {
    if (attachHandle) return attachHandle;
    if (attachStarting) return attachStarting;
    attachStarting = startAttachServer({ home, invoke, subscribe, now, ...opts })
      .then(handle => { attachHandle = handle; return handle; })
      .finally(() => { attachStarting = null; });
    return attachStarting;
  };
  const stopAttach = async () => {
    if (attachStarting) await attachStarting.catch(() => {});
    const handle = attachHandle;
    attachHandle = null;
    if (handle) await handle.close();
  };

  return {
    invoke,
    redactor,
    attachPath: attachSocketPath(home),
    startAttach,
    stopAttach,
    activeRuns: () => [...runs.values()].filter(r => !r.endedAt).map(ctx.publicRun),
    settings: () => ({ ...settings }),
    pending: () => ctx.approvals.list(),
    shutdown() {
      clearInterval(timer); clearInterval(scheduleTimer); ctx.approvals.close(); stopAttach().catch(() => {}); closeMcpConnections().catch(() => {});
      for (const r of runs.values()) if (!r.endedAt) { r.aborter.abort(); r.worker?.stop(); ctx.setState(r, 'interrupted', { error: 'app_exit' }); }
    },
  };
}
