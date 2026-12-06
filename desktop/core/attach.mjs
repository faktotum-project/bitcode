import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fail } from './primitives.mjs';

const MAX_LINE_BYTES = 1024 * 1024;
const PROBE_TIMEOUT_MS = 300;
const STREAM_CHANNELS = new Set(['session', 'run', 'approval', 'sat', 'feed', 'metrics']);
const FORBIDDEN_METHOD_RE = /^(finance\.|rgb\.|approval\.|node\.execute$|run\.revert$|policy\.|settings\.|mode\.|worktree\.(?:integrate|discard)$|git\.(?:init|checkout|stash|remote)$|project\.close$|session\.(?:delete|deleteMany|fork|move|rename\.ai|compact)$|mcp\.(?:add|remove)$|schedule\.(?:save|delete|runNow)$|audio\.transcribe$|remote\.advice$|models\.addLocalProvider$|notes\.set$)/;

/** Return the owner-only Unix domain socket path for CLI-to-Desktop attach. */
export function attachSocketPath(home) {
  return path.join(home, 'attach.sock');
}

function removeSocketIfSafe(sockPath) {
  try {
    const st = lstatSync(sockPath);
    if (st.isSocket()) unlinkSync(sockPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function prepareSocketPath(sockPath) {
  mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
  let st;
  try {
    st = lstatSync(sockPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (!st.isSocket()) throw fail('INVALID_PATH', `Refusing to overwrite non-socket path ${sockPath}`);

  const active = await new Promise((resolve, reject) => {
    const probe = net.createConnection(sockPath);
    const timer = setTimeout(() => { probe.destroy(); resolve(true); }, PROBE_TIMEOUT_MS);
    probe.once('connect', () => { clearTimeout(timer); probe.destroy(); resolve(true); });
    probe.once('error', err => {
      clearTimeout(timer);
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') resolve(false);
      else reject(err);
    });
  });
  if (active) throw fail('ATTACH_ACTIVE', `Attach socket is already active at ${sockPath}`);
  removeSocketIfSafe(sockPath);
}

function sanitizeEvent(channel, payload) {
  if (channel === 'approval' && payload && typeof payload === 'object') {
    const { digest: _digest, ...rest } = payload;
    return rest;
  }
  return payload;
}

function sendLine(socket, message) {
  if (socket.destroyed || !socket.writable) return;
  try { socket.write(JSON.stringify(message) + '\n'); } catch {}
}

/** Start the owner-only (0600) Unix domain socket RPC server for attaching CLI clients. */
export async function startAttachServer({ home, sockPath = attachSocketPath(home), invoke, subscribe, now = Date.now } = {}) {
  if (!sockPath) throw fail('INVALID_PARAMS', 'Attach socket path is required');
  if (typeof invoke !== 'function') throw fail('INVALID_PARAMS', 'Controller invoke function is required');
  await prepareSocketPath(sockPath);

  const clients = new Set();
  const subs = new Map();
  const unsubController = typeof subscribe === 'function'
    ? subscribe((channel, payload) => {
      if (!STREAM_CHANNELS.has(channel)) return;
      const sessionId = payload?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) return;
      const targets = subs.get(sessionId);
      if (!targets?.size) return;
      const frame = { event: channel, sessionId, data: sanitizeEvent(channel, payload) };
      for (const socket of targets) sendLine(socket, frame);
    })
    : () => {};

  async function handleRpc(socket, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
      return sendLine(socket, { id: msg?.id ?? null, ok: false, error: { code: 'INVALID_PARAMS', message: 'Invalid RPC request' } });
    }
    const id = msg.id ?? null;
    const params = msg.params === undefined ? {} : msg.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return sendLine(socket, { id, ok: false, error: { code: 'INVALID_PARAMS', message: 'Invalid RPC params' } });
    }

    try {
      let result;
      if (msg.method === 'ping') {
        result = { pong: true, pid: process.pid, time: now() };
      } else if (msg.method === 'sessions.list') {
        result = await invoke('session.list', params, 'attach');
      } else if (msg.method === 'session.history') {
        const { sessionId, limit } = params;
        if (typeof sessionId !== 'string' || !sessionId) throw fail('INVALID_PARAMS', 'sessionId is required');
        const s = await invoke('session.open', { sessionId }, 'attach');
        const pending = (s.pending || []).map(({ digest: _digest, ...rest }) => rest);
        const messages = Number.isInteger(limit) && limit > 0 ? s.messages.slice(-limit) : s.messages;
        result = { ...s, messages, pending };
      } else if (msg.method === 'session.subscribe') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId) throw fail('INVALID_PARAMS', 'sessionId is required');
        await invoke('session.open', { sessionId }, 'attach');
        let set = subs.get(sessionId);
        if (!set) { set = new Set(); subs.set(sessionId, set); }
        set.add(socket);
        socket._attachSubs.add(sessionId);
        result = { subscribed: true, sessionId };
      } else if (msg.method === 'session.unsubscribe') {
        const { sessionId } = params;
        if (typeof sessionId !== 'string' || !sessionId) throw fail('INVALID_PARAMS', 'sessionId is required');
        subs.get(sessionId)?.delete(socket);
        if (subs.get(sessionId)?.size === 0) subs.delete(sessionId);
        socket._attachSubs.delete(sessionId);
        result = { subscribed: false, sessionId };
      } else if (msg.method === 'session.send') {
        const { sessionId, text, agent } = params;
        if (typeof sessionId !== 'string' || !sessionId || typeof text !== 'string' || !text.trim()) {
          throw fail('INVALID_PARAMS', 'sessionId and text are required');
        }
        // Attached CLI clients never gain UI privileges; human-only financial RPCs stay forbidden.
        result = await invoke('chat.submit', { sessionId, text, ...(typeof agent === 'string' && agent ? { agent } : {}) }, 'attach');
      } else if (FORBIDDEN_METHOD_RE.test(msg.method)) {
        throw fail('FORBIDDEN_ORIGIN', `Method ${msg.method} is forbidden over attach`);
      } else {
        throw fail('NOT_FOUND', `Unknown attach method ${msg.method}`);
      }
      sendLine(socket, { id, ok: true, result });
    } catch (err) {
      sendLine(socket, { id, ok: false, error: { code: err.code || 'INTERNAL', message: err.message || 'Attach error' } });
    }
  }

  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    socket._attachSubs = new Set();
    clients.add(socket);
    let buffer = '';

    const cleanup = () => {
      clients.delete(socket);
      for (const sessionId of socket._attachSubs) {
        subs.get(sessionId)?.delete(socket);
        if (subs.get(sessionId)?.size === 0) subs.delete(sessionId);
      }
      socket._attachSubs.clear();
    };

    socket.on('error', cleanup);
    socket.on('close', cleanup);
    socket.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        sendLine(socket, { id: null, ok: false, error: { code: 'INVALID_PARAMS', message: 'Payload too large' } });
        socket.destroy();
        return;
      }
      for (;;) {
        const idx = buffer.indexOf('\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch {
          sendLine(socket, { id: null, ok: false, error: { code: 'INVALID_PARAMS', message: 'Invalid JSON' } });
          continue;
        }
        handleRpc(socket, parsed);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      try {
        chmodSync(sockPath, 0o600);
        resolve();
      } catch (err) {
        server.close(() => {});
        try { removeSocketIfSafe(sockPath); } catch {}
        reject(err);
      }
    });
  });

  let closing = null;
  return {
    sockPath,
    server,
    close() {
      if (closing) return closing;
      closing = (async () => {
        unsubController();
        for (const sock of clients) {
          sock._attachSubs?.clear();
          sock.destroy();
        }
        clients.clear();
        subs.clear();
        try { removeSocketIfSafe(sockPath); } catch {}
        await new Promise(resolve => server.close(() => resolve()));
      })();
      return closing;
    },
  };
}
