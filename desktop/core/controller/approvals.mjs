import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isExcludedCheckpointPath } from '../../../src/checkpoint.mjs';
import { isReadOnlyCommand } from '../../../src/permissions.mjs';
import { Approvals, atomicJSON, fail, hash, loadJSON, workspacePath } from '../primitives.mjs';
import { unifiedDiff } from '../diff.mjs';
import { DEFAULT_POLICY, SATS, TTL, commandArgv, fileVersion, matchesPolicy } from './constants.mjs';

const CHECKPOINT_BYTES = 4 * 1024 * 1024;

/** Create the approvals, policy, mutation-lease, checkpoint, network-fetch, and RGB-call controller area. */
export function createApprovalsArea(ctx) {
  const { dir, emit, now, redactor, runs, sessions, projects, leases, policies, lockFor, project, log, rgb, sessionEvent } = ctx;

  const approvals = new Approvals({
    redact: v => redactor.value(v),
    emit: (_, req) => {
      emit('approval', req);
      const r = runs.get(req.runId), satId = r?.executingSat || r?.agentId;
      if (SATS.includes(satId)) {
        emit('sat', {
          v: 1, type: req.status === 'pending' ? 'approval:required' : 'approval:resolved',
          satId, sessionId: req.sessionId, runId: req.runId, at: new Date(now()).toISOString(),
          state: req.status === 'pending' ? 'waiting_approval' : 'thinking',
        });
      }
      if (req.status !== 'pending') log({ id: req.id, sessionId: req.sessionId, runId: req.runId, kind: req.kind, status: req.status });
    },
  });

  const policyFile = projectId => path.join(dir, 'projects', projectId, 'policy.json');
  const policy = projectId => {
    if (!policies.has(projectId)) policies.set(projectId, { ...DEFAULT_POLICY, ...loadJSON(policyFile(projectId), DEFAULT_POLICY) });
    return policies.get(projectId);
  };

  function ask(r, kind, subject) {
    const s = sessions.get(r.sessionId);
    approvals.ttl = TTL[kind] || 900_000; // read synchronously by request()
    return approvals.request({
      sessionId: r.sessionId, runId: r.runId, kind, signal: r.aborter.signal,
      subject: { ...subject, projectId: r.projectId, project: projects.get(r.projectId)?.name, session: s?.name, mode: r.config.mode },
    });
  }

  // ---- turn checkpoints: file-tool writes of a run can be reverted while nobody changed those files since ----
  // Shell commands are not tracked; the Timeline says so instead of promising a full undo.
  const checkpointDir = path.join(dir, 'checkpoints');
  const checkpointFile = runId => path.join(checkpointDir, `${runId}.json`);
  function checkpointBefore(r, rel, before) {
    if (isExcludedCheckpointPath(rel, r.root, ctx.home)) return;
    r.checkpoint ||= { runId: r.runId, sessionId: r.sessionId, projectId: r.projectId, root: r.root, prompt: redactor.text(r.prompt.slice(0, 160)), at: now(), files: {}, bytes: 0, complete: true };
    if (rel in r.checkpoint.files) return;
    const size = before === null ? 0 : Buffer.byteLength(before);
    if (r.checkpoint.bytes + size > CHECKPOINT_BYTES) {
      r.checkpoint.complete = false;
      r.checkpoint.files[rel] = { before: undefined, after: null };
    } else {
      r.checkpoint.bytes += size;
      r.checkpoint.files[rel] = { before, after: null };
    }
  }
  function checkpointAfter(r, rel) {
    if (isExcludedCheckpointPath(rel, r.root, ctx.home)) return;
    const c = r.checkpoint; if (!c?.files[rel]) return;
    c.files[rel].after = fileVersion(path.join(c.root, rel)); c.at = now();
    mkdirSync(checkpointDir, { recursive: true, mode: 0o700 });
    atomicJSON(checkpointFile(c.runId), c);
  }
  const loadCheckpoint = runId => {
    if (!/^[0-9a-f-]{36}$/.test(runId || '')) throw fail('INVALID_PARAMS');
    const c = loadJSON(checkpointFile(runId), null);
    if (!c) throw fail('NOT_FOUND', 'No checkpoint for this run');
    return c;
  };
  const checkpointView = c => {
    const files = Object.entries(c.files || {}).map(([rel, f]) => {
      const excluded = isExcludedCheckpointPath(rel, c.root, ctx.home);
      return {
        path: rel, op: f.before === null ? 'create' : 'modify',
        revertible: f.before !== undefined && !c.reverted && !excluded,
        changedSince: excluded ? false : fileVersion(path.join(c.root, rel)) !== f.after,
      };
    });
    return { runId: c.runId, sessionId: c.sessionId, prompt: c.prompt, at: c.at, reverted: !!c.reverted, complete: c.complete, files };
  };

  async function acquire(r, { tool, args = {}, baseVersion }) {
    if (r.readOnly) throw fail('FORBIDDEN', 'Read-only run');
    const pol = policy(r.projectId), mode = r.config.mode, root = r.root;
    let needsApproval, kind, subject, needsLease = true;
    if (tool === 'write_file' || tool === 'edit_file') {
      const file = workspacePath(root, args.path, { write: true });
      const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
      if ((before === null ? null : hash(before)) !== (baseVersion ?? null)) throw fail('STALE_VERSION', `${args.path} changed since it was read`);
      kind = 'patch'; needsApproval = mode === 'manual';
      subject = { files: [{ path: args.path, baseVersion: baseVersion ?? null, newVersion: hash(args.content), op: before === null ? 'create' : 'modify' }], unifiedDiff: unifiedDiff(args.path, before, args.content) };
    } else if (tool === 'bash') {
      const argv = commandArgv(args.command), readOnly = isReadOnlyCommand(args.command), inPolicy = matchesPolicy(pol, argv);
      kind = 'command'; needsLease = !readOnly;
      needsApproval = !(readOnly || (inPolicy && mode !== 'manual'));
      subject = { shell: args.command, argv, cwd: '.', sandbox: 'bwrap', network: 'none', policyVersion: pol.version, reason: readOnly ? 'read-only' : inPolicy ? 'manual mode' : 'not covered by project policy' };
    } else throw fail('INVALID_PARAMS', `Unsupported mutation ${tool}`);

    subject.agentId = r.executingSat || r.agentId;
    subject.model = r.config.satModels[subject.agentId] || r.config.model;
    if (needsApproval) {
      ctx.setState(r, 'awaiting_approval');
      const ok = await ask(r, kind, subject);
      ctx.setState(r, 'running');
      if (!ok) throw fail('POLICY_DENIED', 'Denied by the user');
      if (kind === 'patch') {
        const v = fileVersion(workspacePath(root, args.path));
        if (v !== (baseVersion ?? null)) throw fail('STALE_VERSION', `${args.path} changed during approval`);
      }
    }
    if (kind === 'patch' && !r.worktree) {
      checkpointBefore(r, args.path, existsSync(workspacePath(root, args.path)) ? readFileSync(workspacePath(root, args.path), 'utf8') : null);
    }
    sessionEvent(r.sessionId, 'tool.detail', { runId: r.runId, tool, summary: redactor.text(kind === 'command' ? args.command : args.path), auto: !needsApproval });
    const leaseId = randomUUID();
    const release = needsLease ? await lockFor(root).acquire(r.aborter.signal) : () => {};
    leases.set(leaseId, { release, runId: r.runId, root, path: args.path });
    return { leaseId };
  }

  function releaseLease(r, { leaseId }) {
    const l = leases.get(leaseId); if (!l || l.runId !== r.runId) return false;
    leases.delete(leaseId); l.release();
    if (l.path) checkpointAfter(r, l.path);
    if (l.path) {
      const v = fileVersion(path.join(l.root, l.path));
      emit('file', { projectId: r.projectId, root: l.root, path: l.path, version: v, by: 'agent' });
    }
    return true;
  }

  function cleanup(r) {
    for (const [id, l] of leases) if (l.runId === r.runId) { leases.delete(id); l.release(); }
  }

  async function networkFetch(r, { url }) {
    let u; try { u = new URL(url); } catch { throw fail('INVALID_PARAMS', 'Invalid URL'); }
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) throw fail('POLICY_DENIED', 'Only plain http(s) URLs');
    const dest = { scheme: u.protocol.slice(0, -1), host: u.hostname.toLowerCase(), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
    const pol = policy(r.projectId);
    const allowed = pol.network.destinations.some(d => d.scheme === dest.scheme && d.host === dest.host && d.port === dest.port);
    if (!allowed) {
      ctx.setState(r, 'awaiting_approval');
      const ok = await ask(r, 'network', { destination: dest, url: u.href, reason: 'destination not authorised for this project', agentId: r.agentId });
      ctx.setState(r, 'running');
      if (!ok) throw fail('POLICY_DENIED', 'Network destination denied');
    }
    const res = await fetch(u, { redirect: 'manual', signal: r.aborter.signal, headers: { 'user-agent': 'bitcode-desktop' } });
    if (res.status >= 300 && res.status < 400) return `HTTP ${res.status} redirect to ${res.headers.get('location')} (not followed; request it explicitly)`;
    const body = (await res.text()).slice(0, 256 * 1024);
    return `HTTP ${res.status}\n${body}`;
  }

  // Every RGB state change (invoice, issue, UTXOs, send) is a payment-kind
  // approval in every mode, re-checked against the node's network first.
  async function rgbCall(r, { name, args = {} }) {
    if (r.config.profile !== 'rgb') throw fail('FORBIDDEN', 'RGB tools are only available in the rgb profile');
    const tool = await rgb.tool(name);
    if (r.kind === 'plan' && tool.mutating !== false) throw fail('POLICY_DENIED', 'Plans are read-only');
    if (tool.prepare) { try { args = tool.prepare(args); } catch (e) { throw fail('INVALID_PARAMS', e.message); } }
    if (tool.financial) {
      const env = await rgb.verify();
      if (env.environment !== 'test') throw fail('POLICY_DENIED', `RGB node now reports ${env.reported}; refusing state changes`);
      const readback = tool.readback ? tool.readback(args) : `${name} ${JSON.stringify(args)}`;
      ctx.setState(r, 'awaiting_approval');
      const ok = await ask(r, 'payment', {
        tool: name, readback, ...(tool.preview ? { send: tool.preview(args) } : {}), args, network: env.network, node: env.nodeUrl,
        agentId: r.agentId, model: r.config.model, reason: 'changes the RGB node state on a test network',
      });
      ctx.setState(r, 'running');
      if (!ok) throw fail('POLICY_DENIED', 'Denied by the user');
    }
    sessionEvent(r.sessionId, 'tool.detail', { runId: r.runId, tool: name, summary: redactor.text(tool.readback ? tool.readback(args) : name), auto: !tool.financial });
    return tool.run(args, { signal: r.aborter.signal });
  }

  const methods = {
    'approval.list': ({ sessionId } = {}) => approvals.list().filter(a => !sessionId || a.sessionId === sessionId),
    'approval.resolve': ({ requestId, digest, sessionId, decision }, origin) => {
      const ok = approvals.resolve({ id: requestId, digest, sessionId, decision });
      log({ id: requestId, sessionId, decision, origin }); return ok;
    },
    'policy.get': ({ projectId }) => policy(projectId),
    'policy.propose': async ({ projectId, add }) => {
      const p = project(projectId), current = policy(projectId), next = structuredClone(current);
      if (add?.command) {
        const argv = commandArgv(add.command);
        if (!argv) throw fail('INVALID_PARAMS', 'Only plain argv commands can enter a policy');
        next.commands.push({ argv });
      } else if (add?.destination) {
        const d = add.destination;
        if (!['http', 'https'].includes(d.scheme) || typeof d.host !== 'string' || !Number.isInteger(d.port)) throw fail('INVALID_PARAMS');
        next.network.destinations.push({ scheme: d.scheme, host: d.host.toLowerCase(), port: d.port });
      } else throw fail('INVALID_PARAMS', 'Nothing to add');
      next.version = current.version + 1; next.updatedAt = new Date(now()).toISOString();
      atomicJSON(policyFile(p.projectId), next); policies.set(p.projectId, next);
      log({ kind: 'policy', projectId, version: next.version });
      return next;
    },
    'session.timeline': ({ sessionId }) => {
      ctx.session(sessionId); if (!existsSync(checkpointDir)) return [];
      return readdirSync(checkpointDir).filter(f => f.endsWith('.json')).map(f => { try { return loadJSON(path.join(checkpointDir, f), null); } catch { return null; } })
        .filter(c => c?.sessionId === sessionId).sort((a, b) => b.at - a.at).map(checkpointView);
    },
    'run.revert': ({ runId }) => {
      const c = loadCheckpoint(runId); if (c.reverted) throw fail('INVALID_PARAMS', 'Already reverted');
      if ([...runs.values()].some(r => r.projectId === c.projectId && !r.endedAt)) throw fail('BUSY', 'Wait for the active runs in this project');
      if (Object.keys(c.files || {}).some(rel => isExcludedCheckpointPath(rel, c.root, ctx.home))) {
        throw fail('PATH_DENIED', 'Refusing to revert excluded financial or secret paths');
      }
      const view = checkpointView(c), conflicts = view.files.filter(f => f.changedSince || !f.revertible).map(f => f.path);
      if (conflicts.length) throw fail('REVERT_CONFLICT', `Changed after this turn or too large to restore: ${conflicts.join(', ')}`);
      for (const [rel, f] of Object.entries(c.files)) {
        if (isExcludedCheckpointPath(rel, c.root, ctx.home)) continue;
        const file = workspacePath(c.root, rel, { write: true });
        if (f.before === null) rmSync(file, { force: true }); else writeFileSync(file, f.before);
        emit('file', { projectId: c.projectId, root: c.root, path: rel, version: fileVersion(file), by: 'user' });
      }
      c.reverted = now(); atomicJSON(checkpointFile(runId), c); return checkpointView(c);
    },
  };

  return { approvals, policy, ask, acquire, releaseLease, cleanup, checkpointDir, networkFetch, rgbCall, methods };
}
