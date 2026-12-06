import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setup, sessionIn, until } from './helpers.mjs';
import { connectAttachSocket } from '../../src/commands/attach.mjs';

test('attach server binds owner-only 0600 socket, removes stale socket safely, and cleans up on shutdown', async () => {
  const { c, home, root } = setup();
  const sockPath = path.join(home, 'attach.sock');
  try {
    // Non-socket file at attach.sock must be refused rather than unlinked.
    writeFileSync(sockPath, 'not a socket');
    await assert.rejects(c.startAttach(), { code: 'INVALID_PATH' });
    unlinkSync(sockPath);

    // A genuine stale Unix socket (owner exited without unlinking) is safely unlinked on start.
    execFileSync(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", sockPath]);
    assert.equal(statSync(sockPath).isSocket(), true);

    await c.startAttach();
    assert.equal(existsSync(sockPath), true);
    if (process.platform !== 'win32') assert.equal(statSync(sockPath).mode & 0o777, 0o600);

    // A second attach server on the same active socket refuses to steal it.
    const second = setup({ home });
    try {
      await assert.rejects(second.c.startAttach(), { code: 'ATTACH_ACTIVE' });
    } finally { second.c.shutdown(); }

    const { s } = await sessionIn(c, root);
    const client = await connectAttachSocket(sockPath);
    try {
      const pong = await client.ping();
      assert.equal(pong.pong, true);
      const list = await client.listSessions();
      assert.equal(list[0].sessionId, s.sessionId);
    } finally {
      await client.close();
    }

    await c.stopAttach();
    assert.equal(existsSync(sockPath), false);

    // Starting again and stopping via synchronous shutdown() also removes the socket.
    await c.startAttach();
    assert.equal(existsSync(sockPath), true);
  } finally {
    c.shutdown();
  }
  assert.equal(existsSync(sockPath), false);
});

test('attach socket streams session events, forwards prompts with origin attach, and blocks all human/financial RPCs', async () => {
  const { c, home, root, workers } = setup();
  const sockPath = path.join(home, 'attach.sock');
  try {
    const { s } = await sessionIn(c, root, 'manual');
    const other = await c.invoke('session.create', { projectId: s.projectId, name: 'Other session' }, 'ui:1');
    await c.startAttach();

    const client = await connectAttachSocket(sockPath);
    const seenEvents = [];
    try {
      const unsub = await client.subscribe(s.sessionId, ev => seenEvents.push(ev));

      // Send a prompt via attach; it must run with origin "attach", never "ui:...".
      const sent = await client.send(s.sessionId, 'hello from cli');
      assert.equal(sent.command, false);
      assert.ok(sent.run?.runId);

      await until(() => workers.length === 1);
      // Emit a session event on the subscribed session and another on a different session.
      const leasePromise = workers[0].request('mutation.acquire', { tool: 'write_file', args: { path: 'a.txt', content: 'x\n' }, baseVersion: null });
      await until(() => seenEvents.some(e => e.event === 'approval' && e.data?.status === 'pending'));

      const approvalEv = seenEvents.find(e => e.event === 'approval' && e.data?.status === 'pending');
      assert.equal(approvalEv.sessionId, s.sessionId);
      assert.equal('digest' in approvalEv.data, false, 'attach stream never exposes approval digest');

      const hist = await client.history(s.sessionId);
      assert.equal(hist.sessionId, s.sessionId);
      assert.equal(hist.messages.at(-1).content, 'hello from cli');
      assert.equal('digest' in hist.pending[0], false, 'session.history never exposes approval digest');

      // Events from the other session must not leak to this subscription.
      await c.invoke('chat.submit', { sessionId: other.sessionId, text: 'other prompt' }, 'ui:1');
      await until(() => workers.length === 2);
      assert.equal(seenEvents.some(e => e.sessionId === other.sessionId), false);

      // Human-only and financial operations must stay strictly forbidden over attach.
      for (const [method, params] of [
        ['approval.resolve', { requestId: approvalEv.data.id, digest: '0'.repeat(64), sessionId: s.sessionId, decision: 'approve' }],
        ['finance.bitcoin.execute', { proposalId: 'p1', confirmedId: 'p1' }],
        ['finance.lightning.execute', { proposalId: 'p1', confirmedId: 'p1' }],
        ['finance.cashu.execute', { proposalId: 'p1', confirmedId: 'p1' }],
        ['finance.rgb.execute', { proposalId: 'p1', confirmedId: 'p1' }],
        ['finance.bitcoin.policy', { maxPaymentSats: 10, dailyLimitSats: 10, maxFeeSats: 1, minReserveSats: 0 }],
        ['run.revert', { runId: sent.run.runId }],
        ['settings.set', { key: 'localOnly', value: false }],
        ['mode.set', { sessionId: s.sessionId, mode: 'unattended' }],
      ]) {
        await assert.rejects(client.request(method, params), { code: 'FORBIDDEN_ORIGIN' }, `socket ${method}`);
        await assert.rejects(c.invoke(method, params, 'attach'), { code: 'FORBIDDEN_ORIGIN' }, `controller ${method}`);
      }

      // Slash commands over session.send / chat.submit are blocked for origin "attach".
      await assert.rejects(client.send(s.sessionId, '/approve deadbeef'), { code: 'FORBIDDEN_ORIGIN' });
      await assert.rejects(c.invoke('chat.submit', { sessionId: s.sessionId, text: '/mode unattended' }, 'attach'), { code: 'FORBIDDEN_ORIGIN' });

      // Resolve approval legitimately via Desktop UI and finish the run.
      const pending = c.pending().find(p => p.sessionId === s.sessionId);
      await c.invoke('approval.resolve', { requestId: pending.id, digest: pending.digest, sessionId: s.sessionId, decision: 'deny' }, 'ui:1');
      await leasePromise;
      workers[0].onMessage({ type: 'done', answer: 'finished' });
      workers[1].onMessage({ type: 'done', answer: 'other done' });
      await until(() => seenEvents.some(e => e.event === 'run' && e.data?.state === 'success'));
      await unsub();
    } finally {
      await client.close();
    }
  } finally {
    c.shutdown();
  }
});

test('attach server handles malformed JSON and unknown methods without dropping connection', async () => {
  const { c, home } = setup();
  const sockPath = path.join(home, 'attach.sock');
  try {
    await c.startAttach();
    const raw = net.createConnection(sockPath);
    await new Promise(resolve => raw.once('connect', resolve));
    raw.setEncoding('utf8');
    const lines = [];
    raw.on('data', chunk => {
      for (const line of chunk.split('\n')) if (line.trim()) lines.push(JSON.parse(line));
    });
    raw.write('{bad json\n');
    raw.write(JSON.stringify({ id: 7, method: 'no.such.method' }) + '\n');
    raw.write(JSON.stringify({ id: 8, method: 'ping' }) + '\n');
    await until(() => lines.length >= 3);
    assert.equal(lines[0].error.code, 'INVALID_PARAMS');
    assert.equal(lines[1].id, 7);
    assert.equal(lines[1].error.code, 'NOT_FOUND');
    assert.equal(lines[2].id, 8);
    assert.equal(lines[2].ok, true);
    raw.destroy();
  } finally {
    c.shutdown();
  }
});
