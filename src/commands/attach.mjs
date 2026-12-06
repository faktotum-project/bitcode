import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { bitcodeHome } from "../paths.mjs";
import * as t from "../theme.mjs";

export function defaultAttachSocketPath() {
  return path.join(bitcodeHome(), "attach.sock");
}

function formatSessions(sessions) {
  if (!sessions.length) return "No active Desktop sessions.";
  return sessions.map((s, i) => {
    const status = s.active ? t.ok("active") : t.faint("idle");
    const name = s.name || "(untitled)";
    return `${i + 1}. ${t.bold(s.sessionId)}  ${name}  [${s.mode || "assisted"}]  ${status}`;
  }).join("\n");
}

function formatMessageLine(m) {
  const text = String(m?.content ?? "").trim();
  if (!text) return null;
  if (m.role === "user") return `${t.accent("you:")} ${text}`;
  if (m.role === "assistant") return `${t.bold("assistant:")} ${text}`;
  return null;
}

/** Connect to the Desktop attach Unix domain socket and expose line-delimited JSON RPC helpers. */
export async function connectAttachSocket(sockPath = defaultAttachSocketPath(), { timeoutMs = 5000 } = {}) {
  const socket = await new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath);
    const onError = err => {
      conn.destroy();
      reject(Object.assign(new Error(`Desktop attach socket unavailable at ${sockPath}: ${err.message}`), { code: err.code || "ATTACH_UNAVAILABLE" }));
    };
    conn.once("error", onError);
    conn.once("connect", () => {
      conn.off("error", onError);
      resolve(conn);
    });
  });

  socket.setEncoding("utf8");
  let seq = 0;
  let buffer = "";
  let closedDone = false;
  const pending = new Map();
  const listeners = new Set();
  let resolveClosed;
  const closed = new Promise(r => { resolveClosed = r; });

  const failPending = reason => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(reason);
    }
  };

  const finishClose = () => {
    if (closedDone) return;
    closedDone = true;
    failPending(Object.assign(new Error("Attach socket closed"), { code: "ATTACH_CLOSED" }));
    resolveClosed();
  };

  socket.on("close", finishClose);
  socket.on("error", err => failPending(Object.assign(new Error(err.message), { code: err.code || "ATTACH_ERROR" })));
  socket.on("data", chunk => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.id !== undefined && msg.id !== null) {
        const entry = pending.get(msg.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(Object.assign(new Error(msg.error?.message || "Attach RPC failed"), { code: msg.error?.code || "RPC_ERROR" }));
      } else if (msg?.event) {
        for (const fn of listeners) {
          try { fn(msg); } catch {}
        }
      }
    }
  });

  function request(method, params = {}, { timeoutMs: reqTimeout = timeoutMs } = {}) {
    if (closedDone || socket.destroyed) {
      return Promise.reject(Object.assign(new Error("Attach socket is closed"), { code: "ATTACH_CLOSED" }));
    }
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`Attach request timed out: ${method}`), { code: "TIMEOUT" }));
      }, reqTimeout);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      socket.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  const onEvent = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  return {
    sockPath,
    closed,
    request,
    onEvent,
    ping: () => request("ping"),
    listSessions: (params = {}) => request("sessions.list", params),
    history: (sessionId, params = {}) => request("session.history", { sessionId, ...params }),
    send: (sessionId, text, extra = {}) => request("session.send", { sessionId, text, ...extra }),
    async subscribe(sessionId, listener) {
      const off = listener ? onEvent(listener) : () => {};
      try {
        await request("session.subscribe", { sessionId });
        return async () => { off(); await request("session.unsubscribe", { sessionId }).catch(() => {}); };
      } catch (err) {
        off();
        throw err;
      }
    },
    async close() {
      if (!socket.destroyed) socket.end();
      await closed;
    },
  };
}

function renderStreamEvent(msg, { writeOut, writeRaw, state }) {
  const { event, data } = msg;
  if (event === "session" && data?.type === "message.delta") {
    state.streaming = true;
    writeRaw(String(data.data?.text || ""));
  } else if (event === "session" && data?.type === "tool.detail") {
    if (state.streaming) { writeRaw("\n"); state.streaming = false; }
    writeOut(t.faint(`[tool ${data.data?.tool || "run"}] ${data.data?.summary || ""}`));
  } else if (event === "run") {
    if (state.streaming && ["success", "error", "cancelled", "interrupted", "awaiting_approval"].includes(data?.state)) {
      writeRaw("\n");
      state.streaming = false;
    }
    if (data?.state === "error" && data?.error) writeOut(t.danger(`run error: ${data.error}`));
    else if (data?.state === "awaiting_approval") writeOut(t.accent("Waiting for approval in the Desktop window."));
  } else if (event === "approval" && data?.status === "pending") {
    if (state.streaming) { writeRaw("\n"); state.streaming = false; }
    writeOut(t.accent(`Approval requested (${data.kind}): review in the Desktop window.`));
  }
}

/** CLI `bitcode attach [list|<session-id>]` command handler. */
export async function attachCommand(args = [], _config = {}, opts = {}) {
  const [sub, ...rest] = args;
  if ((sub === "list" && rest.length > 0) || (sub && rest.length > 0)) {
    throw new Error("usage: bitcode attach [list|<session-id>]");
  }
  const sockPath = opts.sockPath || defaultAttachSocketPath();
  const connect = opts.connect || connectAttachSocket;
  const writeOut = opts.out || (s => process.stdout.write(String(s) + "\n"));
  const writeRaw = opts.writeRaw || (s => process.stdout.write(String(s)));
  const writeErr = opts.err || (s => process.stderr.write(String(s) + "\n"));
  const stdin = opts.stdin || process.stdin;

  const client = await connect(sockPath);
  try {
    if (sub === "list" || (!sub && opts.json)) {
      const sessions = await client.listSessions();
      writeOut(opts.json ? JSON.stringify(sessions) : formatSessions(sessions));
      return;
    }

    let sessionId = sub;
    if (!sessionId) {
      const sessions = await client.listSessions();
      if (!sessions.length) { writeOut("No active Desktop sessions."); return; }
      if (!stdin.isTTY && !opts.stdin && !opts.prompt) { writeOut(formatSessions(sessions)); return; }
      if (sessions.length === 1) {
        sessionId = sessions[0].sessionId;
      } else {
        writeOut(formatSessions(sessions));
        const rlPick = readline.createInterface({ input: stdin, output: process.stdout, terminal: Boolean(stdin.isTTY) });
        const picked = await new Promise(resolve => rlPick.question("Select session (number or id): ", resolve));
        rlPick.close();
        const trimmed = picked.trim();
        const num = Number(trimmed);
        sessionId = Number.isInteger(num) && num >= 1 && num <= sessions.length
          ? sessions[num - 1].sessionId
          : (sessions.find(s => s.sessionId === trimmed || s.sessionId.startsWith(trimmed))?.sessionId || "");
        if (!sessionId) throw new Error("invalid session selection");
      }
    }

    if (opts.prompt) {
      const res = await client.send(sessionId, opts.prompt);
      writeOut(opts.json ? JSON.stringify(res) : `sent to ${sessionId}${res?.run?.runId ? ` (run ${res.run.runId})` : ""}`);
      return;
    }

    const detail = await client.history(sessionId);
    writeOut(t.bold(`Attached to ${detail.name || detail.sessionId} (${detail.sessionId}) [${detail.mode || "assisted"}]`));
    for (const m of (detail.messages || []).slice(-20)) {
      const line = formatMessageLine(m);
      if (line) writeOut(line);
    }
    if (detail.pending?.length) writeOut(t.accent(`${detail.pending.length} pending approval(s): review in the Desktop window.`));

    const state = { streaming: false };
    await client.subscribe(sessionId, msg => renderStreamEvent(msg, { writeOut, writeRaw, state }));

    const interactive = Boolean(stdin.isTTY);
    const rl = readline.createInterface({ input: stdin, terminal: interactive });
    if (interactive) writeRaw(t.accent("attach> "));
    const onSigint = () => rl.close();
    process.once("SIGINT", onSigint);
    try {
      await Promise.race([
        client.closed,
        (async () => {
          for await (const line of rl) {
            const text = line.trim();
            if (text === "/exit" || text === "/quit") break;
            if (text.startsWith("/")) {
              writeErr("Slash commands and approvals are disabled over attach; use the Desktop window.");
            } else if (text) {
              try { await client.send(sessionId, text); } catch (err) { writeErr(`error: ${err.message}`); }
            }
            if (interactive) writeRaw(t.accent("attach> "));
          }
        })(),
      ]);
    } finally {
      process.removeListener("SIGINT", onSigint);
      rl.close();
    }
  } finally {
    await client.close();
  }
}
