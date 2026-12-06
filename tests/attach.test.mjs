import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { parseArgs } from "../src/cli.mjs";
import { cliHelp } from "../src/commands/help.mjs";
import { attachCommand, connectAttachSocket, defaultAttachSocketPath } from "../src/commands/attach.mjs";

function startMockAttachServer(t, { sessions = [], historyById = {}, onSend } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bc-cli-attach-"));
  const sockPath = path.join(dir, "attach.sock");
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", chunk => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const send = payload => socket.write(JSON.stringify(payload) + "\n");
        if (msg.method === "ping") send({ id: msg.id, ok: true, result: { pong: true } });
        else if (msg.method === "sessions.list") send({ id: msg.id, ok: true, result: sessions });
        else if (msg.method === "session.history") {
          const item = historyById[msg.params?.sessionId];
          if (!item) send({ id: msg.id, ok: false, error: { code: "NOT_FOUND", message: "Unknown session" } });
          else send({ id: msg.id, ok: true, result: item });
        } else if (msg.method === "session.subscribe") {
          send({ id: msg.id, ok: true, result: { subscribed: true, sessionId: msg.params.sessionId } });
          socket.write(JSON.stringify({ event: "session", sessionId: msg.params.sessionId, data: { sessionId: msg.params.sessionId, type: "message.delta", data: { text: "streamed reply" } } }) + "\n");
          socket.write(JSON.stringify({ event: "session", sessionId: msg.params.sessionId, data: { sessionId: msg.params.sessionId, type: "tool.detail", data: { tool: "read_file", summary: "a.mjs" } } }) + "\n");
          socket.write(JSON.stringify({ event: "approval", sessionId: msg.params.sessionId, data: { id: "apr_1", kind: "patch", status: "pending" } }) + "\n");
          socket.write(JSON.stringify({ event: "run", sessionId: msg.params.sessionId, data: { sessionId: msg.params.sessionId, state: "success" } }) + "\n");
        } else if (msg.method === "session.unsubscribe") {
          send({ id: msg.id, ok: true, result: { subscribed: false, sessionId: msg.params.sessionId } });
        } else if (msg.method === "session.send") {
          if (String(msg.params?.text || "").startsWith("/")) {
            send({ id: msg.id, ok: false, error: { code: "FORBIDDEN_ORIGIN", message: "Commands forbidden" } });
          } else {
            onSend?.(msg.params);
            send({ id: msg.id, ok: true, result: { command: false, run: { runId: "run-123" } } });
          }
        } else {
          send({ id: msg.id, ok: false, error: { code: "NOT_FOUND", message: "Unknown method" } });
        }
      }
    });
  });
  return new Promise(resolve => {
    server.listen(sockPath, () => {
      t.after(async () => {
        for (const s of sockets) s.destroy();
        await new Promise(r => server.close(r));
        rmSync(dir, { recursive: true, force: true });
      });
      resolve({ sockPath, server });
    });
  });
}

test("CLI parses attach command variants and documents attach in help", () => {
  assert.deepEqual(parseArgs(["attach"]), { yolo: false, print: false, sats: false, model: null, prompt: null, command: "attach", resume: null, commandArgs: [] });
  assert.deepEqual(parseArgs(["attach", "list"]).commandArgs, ["list"]);
  assert.deepEqual(parseArgs(["attach", "sess_1"]).commandArgs, ["sess_1"]);
  assert.match(cliHelp(), /bitcode attach \[list\|<session-id>\]/);
  assert.match(defaultAttachSocketPath(), /attach\.sock$/);
});

test("connectAttachSocket rejects cleanly when Desktop socket is missing", async () => {
  await assert.rejects(connectAttachSocket(path.join(os.tmpdir(), "nonexistent-bitcode-attach.sock")), /Desktop attach socket unavailable/);
});

test("attachCommand lists sessions in plain and JSON mode and sends one-shot prompts", async (t) => {
  const sent = [];
  const sessions = [{ sessionId: "s-1", name: "Fix fees", mode: "assisted", active: true }];
  const { sockPath } = await startMockAttachServer(t, {
    sessions,
    historyById: { "s-1": { sessionId: "s-1", name: "Fix fees", mode: "assisted", messages: [{ role: "user", content: "hi" }], pending: [] } },
    onSend: p => sent.push(p),
  });

  const jsonOut = [];
  await attachCommand(["list"], {}, { sockPath, json: true, out: s => jsonOut.push(s) });
  assert.deepEqual(JSON.parse(jsonOut[0]), sessions);

  const plainOut = [];
  await attachCommand(["list"], {}, { sockPath, out: s => plainOut.push(s) });
  assert.match(plainOut[0], /s-1/);
  assert.match(plainOut[0], /Fix fees/);

  const promptOut = [];
  await attachCommand(["s-1"], {}, { sockPath, prompt: "check tests", out: s => promptOut.push(s) });
  assert.deepEqual(sent, [{ sessionId: "s-1", text: "check tests" }]);
  assert.match(promptOut[0], /sent to s-1 \(run run-123\)/);
});

test("attachCommand streams history and events, blocks slash commands, and exits on /quit", async (t) => {
  const sent = [];
  const { sockPath } = await startMockAttachServer(t, {
    sessions: [{ sessionId: "s-1", name: "Debug", mode: "manual", active: false }],
    historyById: {
      "s-1": {
        sessionId: "s-1", name: "Debug", mode: "manual",
        messages: [{ role: "user", content: "first" }, { role: "assistant", content: "ready" }],
        pending: [{ id: "apr_1", kind: "patch" }],
      },
    },
    onSend: p => sent.push(p),
  });

  const stdin = new PassThrough();
  const outLines = [];
  const rawChunks = [];
  const errLines = [];

  const done = attachCommand(["s-1"], {}, {
    sockPath,
    stdin,
    out: s => outLines.push(s),
    writeRaw: s => rawChunks.push(s),
    err: s => errLines.push(s),
  });

  stdin.write("/approve abcdef\n");
  stdin.write("run unit tests\n");
  stdin.write("/quit\n");
  stdin.end();
  await done;

  assert.match(outLines.join("\n"), /Attached to Debug \(s-1\)/);
  assert.match(outLines.join("\n"), /pending approval/);
  assert.match(outLines.join("\n"), /\[tool read_file\] a\.mjs/);
  assert.match(outLines.join("\n"), /Approval requested \(patch\)/);
  assert.match(rawChunks.join(""), /streamed reply/);
  assert.match(errLines.join("\n"), /Slash commands and approvals are disabled over attach/);
  assert.deepEqual(sent, [{ sessionId: "s-1", text: "run unit tests" }]);
});

test("attachCommand handles empty session list, non-TTY fallback, and bad usage", async (t) => {
  await assert.rejects(attachCommand(["list", "extra"]), /usage: bitcode attach/);

  const emptySrv = await startMockAttachServer(t, { sessions: [] });
  const emptyOut = [];
  await attachCommand([], {}, { sockPath: emptySrv.sockPath, out: s => emptyOut.push(s) });
  assert.deepEqual(emptyOut, ["No active Desktop sessions."]);

  const multiSrv = await startMockAttachServer(t, {
    sessions: [
      { sessionId: "s-1", name: "One", mode: "assisted", active: true },
      { sessionId: "s-2", name: "Two", mode: "manual", active: false },
    ],
  });
  const nonTtyOut = [];
  await attachCommand([], {}, { sockPath: multiSrv.sockPath, out: s => nonTtyOut.push(s) });
  assert.match(nonTtyOut[0], /s-1/);
  assert.match(nonTtyOut[0], /s-2/);

  const jsonOut = [];
  await attachCommand([], {}, { sockPath: multiSrv.sockPath, json: true, out: s => jsonOut.push(s) });
  assert.equal(JSON.parse(jsonOut[0]).length, 2);

  // Also test bare attach with single session via injected stdin
  const singleSrv = await startMockAttachServer(t, {
    sessions: [{ sessionId: "s-only", name: "Solo", mode: "assisted", active: false }],
    historyById: { "s-only": { sessionId: "s-only", name: "Solo", mode: "assisted", messages: [], pending: [] } },
  });
  const stdin = new PassThrough();
  const singleOut = [];
  const p = attachCommand([], {}, { sockPath: singleSrv.sockPath, stdin, out: s => singleOut.push(s), writeRaw: () => {} });
  stdin.write("/exit\n");
  stdin.end();
  await p;
  assert.match(singleOut.join("\n"), /Attached to Solo \(s-only\)/);
});
