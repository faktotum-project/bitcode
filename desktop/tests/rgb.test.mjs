import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setup, sessionIn, until, config } from './helpers.mjs';
import { fixCommand, probeNode, sameNode } from '../core/rgb-nodes.mjs';
import { setFinancePolicy, financeStatus } from '../../src/finance/engine.mjs';
import { proposalFields } from '../../src/finance/review.mjs';

const USDT = 'rgb:lX~ToKsO-Iup7dJ5-UM794sA-9WD21ge-VHYzBGb-E9PA_h0';
const FUTURE_EXPIRY = Math.floor(Date.now() / 1000) + 86_400;
const INVOICE = `rgb:~/~/~/sbc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty?expiry=${FUTURE_EXPIRY}&endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc`;
const INVOICE_2 = `rgb:~/~/~/sbc:utxob:_secondRecipientId-abcdef012345?expiry=${FUTURE_EXPIRY}&endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc`;
const rgbConfig = { ...config, mcp: { kaleido: { command: '/bin/false', env: { RLN_NODE_URL: 'http://127.0.0.1:3001' } } } };

function fakeNode(network) {
  const calls = [];
  let transferStatus = 'WaitingConfirmations';
  const tool = (name, mutating, result) => ({ name: `mcp_kaleido_${name}`, mcpServer: 'kaleido', mutating, description: name,
    parameters: { type: 'object', properties: {} }, run: async args => {
      calls.push([name, args]);
      if (name === 'rln_list_transfers') {
        const last = calls.filter(([n]) => n === 'rln_send_asset').at(-1)?.[1];
        return JSON.stringify(last ? [{ idx: 1, kind: 'Send', status: transferStatus, amount_raw: last.amount, txid: 'abc', recipient_id: last.recipient_id }] : []);
      }
      return JSON.stringify(typeof result === 'function' ? result(args) : result);
    } });
  const tools = [
    tool('rln_get_node_info', false, { pubkey: '02' + 'aa'.repeat(32) }),
    tool('rln_list_assets', false, [{ asset_id: USDT, ticker: 'USDT', precision: 6, balance: { settled: 93000000, future: 93000000, spendable: 93000000 } }]),
    tool('rln_send_asset', true, args => ({ sent: true, txid: 'abc', amount_raw: args.amount })),
    tool('rln_create_rgb_invoice', true, { invoice: INVOICE, recipient_id: 'sbc:utxob:new' }),
    tool('rln_refresh_transfers', false, { refreshed: true }),
    tool('rln_list_transfers', false, []),
  ];
  return {
    calls,
    setTransferStatus: s => { transferStatus = s; },
    rgbFetch: async () => ({ ok: true, json: async () => ({ network, height: 3493975 }) }),
    rgbMcpTools: async () => ({ tools, servers: [{ name: 'kaleido', ok: true }] }),
  };
}

function isolateFinanceHome(t, home) {
  const prev = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(home, 'bitcode-home');
  t.after(() => { if (prev === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = prev; });
}

test('rgb profile is refused when the node reports mainnet', async () => {
  const node = fakeNode('Bitcoin');
  const { c, root } = setup({ config: rgbConfig, ...node });
  try {
    const { s } = await sessionIn(c, root);
    await assert.rejects(c.invoke('chat.submit', { sessionId: s.sessionId, text: '/profile rgb' }, 'ui:1'), { code: 'POLICY_DENIED' });
  } finally { c.shutdown(); }
});

test('rgb session: worker gets only node tools, send_asset is proposal-only, other mutating tools ask payment approval', async t => {
  const node = fakeNode('SignetCustom');
  const { c, home, root, events, workers } = setup({ config: rgbConfig, ...node });
  isolateFinanceHome(t, home);
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 1_000, minReserveSats: 0 }, { root: path.join(home, 'desktop') });
  try {
    const { s } = await sessionIn(c, root);
    const switched = await c.invoke('chat.submit', { sessionId: s.sessionId, text: '/profile rgb' }, 'ui:1');
    assert.equal(switched.result.profile, 'rgb'); assert.equal(switched.result.network, 'signet');
    await c.invoke('chat.submit', { sessionId: s.sessionId, text: 'invia 2 USDT' }, 'ui:1');
    await until(() => workers.length);
    const start = workers[0].sent.find(m => m.type === 'start');
    assert.equal(start.profile, 'rgb');
    assert.deepEqual(start.rgbTools.map(t => [t.name, t.financial]), [
      ['mcp_kaleido_rln_get_node_info', false],
      ['mcp_kaleido_rln_list_assets', false],
      ['mcp_kaleido_rln_send_asset', false],
      ['mcp_kaleido_rln_create_rgb_invoice', true],
      ['mcp_kaleido_rln_refresh_transfers', false],
      ['mcp_kaleido_rln_list_transfers', false],
    ]);

    const listed = await workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_list_assets', args: {} });
    assert.equal(JSON.parse(listed.result)[0].balance_display.spendable, '93 USDT');
    assert.equal(events.filter(([ch]) => ch === 'approval').length, 0);

    // Wait for exactly n pending requests and return them.
    const poll = async n => {
      for (let i = 0; i < 200; i++) { const list = await c.invoke('approval.list', {}); if (list.length === n) return list; await new Promise(r => setTimeout(r, 5)); }
      throw new Error(`expected ${n} pending approvals`);
    };
    const refused = await workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_send_asset', args: { asset_id: 'rgb:invented', amount: 2, recipient_id: INVOICE } });
    assert.match(refused.error, /INVALID_PARAMS: asset rgb:invented is not held/);
    const badDecimal = await workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_send_asset', args: { asset_id: USDT, amount: '2.1234567', recipient_id: INVOICE } });
    assert.match(badDecimal.error, /INVALID_PARAMS:.*exceeding asset precision 6/);

    // send_asset in worker only prepares a proposal and emits it; never calls rln_send_asset on the node!
    const preparedCall = await workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_send_asset', args: { asset_id: USDT, amount: '2.5', recipient_id: INVOICE } });
    assert.match(preparedCall.result, /Payment proposal prepared \(prepared\)/);
    assert.match(preparedCall.result, /2\.5 USDT \(2500000 base units\)/);
    assert.equal(node.calls.filter(([n]) => n === 'rln_send_asset').length, 0);
    const proposalEvent = events.find(([ch, p]) => ch === 'finance' && p.type === 'proposal')?.[1]?.proposal;
    assert.equal(proposalEvent.baseUnits, 2_500_000);

    // Only human-approved finance.rgb.execute runs rln_send_asset once
    await assert.rejects(c.invoke('finance.rgb.execute', { proposalId: proposalEvent.id, confirmedId: proposalEvent.id }), { code: 'FORBIDDEN_ORIGIN' });
    await assert.rejects(c.invoke('finance.rgb.execute', { proposalId: proposalEvent.id, confirmedId: 'wrong' }, 'ui:1'), { code: 'APPROVAL_DIGEST_MISMATCH' });
    const executed = await c.invoke('finance.rgb.execute', { proposalId: proposalEvent.id, confirmedId: proposalEvent.id }, 'ui:1');
    assert.equal(executed.status, 'submitted');
    assert.deepEqual(node.calls.filter(([n]) => n === 'rln_send_asset').at(-1), ['rln_send_asset', {
      asset_id: USDT,
      recipient_id: 'sbc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty',
      amount: 2_500_000,
      transport_endpoints: ['rpcs://proxy.iriswallet.com/0.2/json-rpc'],
    }]);

    // Other mutating RGB tools (like create_rgb_invoice) still take the payment approval gate
    const invReq = workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_create_rgb_invoice', args: {} });
    const [req] = await poll(1);
    assert.equal(req.kind, 'payment');
    await c.invoke('approval.resolve', { requestId: req.id, digest: req.digest, sessionId: s.sessionId, decision: 'deny' }, 'ui:1');
    assert.match((await invReq).error, /POLICY_DENIED/);
  } finally { c.shutdown(); }
});

test('desktop finance.rgb prepares, reviews with canonical fields, executes once, and reconciles', async t => {
  const node = fakeNode('SignetCustom');
  const { c, home } = setup({ config: rgbConfig, ...node });
  isolateFinanceHome(t, home);
  const finRoot = path.join(home, 'desktop');
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 1_000, minReserveSats: 0 }, { root: finRoot });
  try {
    const p = await c.invoke('finance.rgb.prepare', { assetId: USDT, invoice: INVOICE_2, amount: '1.25' }, 'ui:1');
    assert.equal(p.rail, 'rgb');
    assert.equal(p.baseUnits, 1_250_000);
    assert.deepEqual(p.fields, proposalFields(p));
    const reviewed = await c.invoke('finance.rgb.review', { proposalId: p.id });
    assert.deepEqual(reviewed.fields, proposalFields(p));
    const exec = await c.invoke('finance.rgb.execute', { proposalId: p.id, confirmedId: p.id }, 'ui:1');
    assert.equal(exec.status, 'submitted');
    await assert.rejects(c.invoke('finance.rgb.execute', { proposalId: p.id, confirmedId: p.id }, 'ui:1'), /submitted/);
    node.setTransferStatus('Settled');
    const rec = await c.invoke('finance.rgb.reconcile', { proposalId: p.id }, 'ui:1');
    assert.equal(rec.status, 'confirmed');
    assert.equal(financeStatus({ root: finRoot }).proposals[0].status, 'confirmed');
    const mainnetCtrl = setup({ config: rgbConfig, ...fakeNode('Bitcoin') });
    try {
      await assert.rejects(mainnetCtrl.c.invoke('finance.rgb.prepare', { assetId: USDT, invoice: INVOICE, amount: '1' }, 'ui:1'), { code: 'ENV_READ_ONLY' });
    } finally { mainnetCtrl.c.shutdown(); }
  } finally { c.shutdown(); }
});

test('rgb tools are refused outside the rgb profile', async () => {
  const node = fakeNode('SignetCustom');
  const { c, root, workers } = setup({ config: rgbConfig, ...node });
  try {
    const { s } = await sessionIn(c, root);
    await c.invoke('chat.submit', { sessionId: s.sessionId, text: 'ciao' }, 'ui:1');
    await until(() => workers.length);
    assert.match((await workers[0].request('rgb.call', { name: 'mcp_kaleido_rln_list_assets', args: {} })).error, /FORBIDDEN/);
  } finally { c.shutdown(); }
});

test('rgb.overview reads the node through a WDK account and converts balances exactly', async t => {
  const node = fakeNode('SignetCustom');
  let disposed = false, filters = [];
  const account = {
    constructor: { name: 'RlnAccount' },
    refreshTransfers: async () => {},
    getNodeInfo: async () => ({ pubkey: '03b6', num_channels: 0, num_usable_channels: 0, num_peers: 0 }),
    getBtcBalance: async () => ({ vanilla: { settled: 21064, future: 21064, spendable: 21064 }, colored: { settled: 14000, future: 14000, spendable: 14000 } }),
    listAssets: async () => ({ nia: [{ asset_id: USDT, ticker: 'USDT', name: 'Tether USD', precision: 6, balance: { settled: 91000000, future: 92500000, spendable: 91000000 } }] }),
    _rln: { listTransfers: async body => { filters.push(body); return { transfers: [
      { kind: 'Send', status: 'Settled', txid: 'a1', updated_at: 20, requested_assignment: { type: 'Fungible', value: 1000000 } },
      { kind: 'ReceiveBlind', status: 'WaitingConfirmations', txid: null, created_at: 30, assignments: [{ type: 'Fungible', value: 1500000 }] }] }; } },
  };
  const { c, home } = setup({ config: rgbConfig, ...node, rgbWdkAccount: async url => { assert.equal(url, 'http://127.0.0.1:3001'); return { account, dispose: () => { disposed = true; } }; } });
  isolateFinanceHome(t, home);
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 1_000, minReserveSats: 0 }, { root: path.join(home, 'desktop') });
  try {
    const o = await c.invoke('rgb.overview', {});
    assert.equal(o.env.environment, 'test'); assert.equal(o.env.network, 'signet');
    assert.equal(o.canSpend, true);
    assert.deepEqual(o.via, { core: '@tetherto/wdk', wallet: '@kaleidorg/wdk-wallet-rln', account: 'RlnAccount' });
    assert.deepEqual(o.btc, { vanillaSats: 21064, coloredSats: 14000, pendingSats: 0 });
    assert.deepEqual(o.assets.map(a => [a.ticker, a.spendable, a.settled, a.future]), [['USDT', '91', '91', '92.5']]);
    assert.deepEqual(o.transfers.map(x => [x.kind, x.amount, x.status]), [['ReceiveBlind', '1.5', 'WaitingConfirmations'], ['Send', '1', 'Settled']]);
    assert.deepEqual(filters, [{ asset_filter: { type: 'Id', value: USDT } }]);
    assert.equal(disposed, true);
  } finally { c.shutdown(); }
});

test('rgb.overview reports a missing node configuration instead of failing', async () => {
  const { c } = setup({ config: { ...config, mcp: {} } });
  try { assert.equal((await c.invoke('rgb.overview', {})).env.status, 'not_configured'); } finally { c.shutdown(); }
});

// Two kaleido-cli nodes: the app's (3001) and a demo receiver (3002).
function kaleidoHome() {
  const dir = mkdtempSync(path.join(tmpdir(), 'bitcode-kaleido-'));
  for (const [name, port] of [['default', 3001], ['receiver', 3002]]) {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'docker-compose.yml'), `services:\n  rgb_node:\n    image: kaleidoswap/rgb-lightning-node:0.10.0\n    ports:\n    - 127.0.0.1:${port}:3001\n    - 9735:9735\n`);
  }
  return dir;
}
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
const LOCKED = answer(403, { error: 'Node is locked (hint: call unlock)', code: 403, name: 'LockedNode' });

test('a locked node explains itself and offers the unlock command for every node found', async () => {
  const rgbHome = kaleidoHome();
  const rgbFetch = async url => new URL(url).port === '3001' ? LOCKED : answer(200, { network: 'SignetCustom', height: 7 });
  const { c, root } = setup({ config: rgbConfig, rgbFetch, rgbHome, rgbKaleido: () => '/home/u/.local/local/bin/kaleido' });
  try {
    const o = await c.invoke('rgb.overview', {});
    assert.equal(o.env.status, 'locked'); assert.equal(o.env.fix, 'unlock'); assert.equal(o.env.nodeUrl, 'http://127.0.0.1:3001');
    assert.match(o.env.error, /locked: it needs its password/);
    assert.deepEqual(o.nodes.map(n => [n.name, n.configured, n.status, n.fix, n.network]),
      [['default', true, 'locked', 'unlock', null], ['receiver', false, 'connected', null, 'signet']]);
    assert.deepEqual(await c.invoke('rgb.fix', { action: 'unlock', nodeUrl: 'http://localhost:3002' }),
      { command: '/home/u/.local/local/bin/kaleido --node-url http://localhost:3002 node unlock' });
    await assert.rejects(c.invoke('rgb.fix', { action: 'unlock', nodeUrl: 'http://localhost:9999' }), { code: 'INVALID_PARAMS' });
    await assert.rejects(c.invoke('rgb.fix', { action: 'rm -rf', nodeUrl: 'http://localhost:3001' }), { code: 'INVALID_PARAMS' });
    const { s } = await sessionIn(c, root);
    await assert.rejects(c.invoke('chat.submit', { sessionId: s.sessionId, text: '/profile rgb' }, 'ui:1'), { code: 'RGB_LOCKED' });
  } finally { c.shutdown(); }
});

test('a stopped node offers docker compose for its own compose file; no kaleido means no unlock button', async () => {
  const rgbHome = kaleidoHome();
  const rgbFetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const { c } = setup({ config: rgbConfig, rgbFetch, rgbHome, rgbKaleido: () => null });
  try {
    const o = await c.invoke('rgb.overview', {});
    assert.equal(o.env.status, 'stopped'); assert.equal(o.env.fix, 'start');
    assert.deepEqual(await c.invoke('rgb.fix', { action: 'start', nodeUrl: 'http://localhost:3002' }),
      { command: `docker compose -f ${path.join(rgbHome, 'receiver', 'docker-compose.yml')} up -d` });
    await assert.rejects(c.invoke('rgb.fix', { action: 'unlock', nodeUrl: 'http://localhost:3001' }), { code: 'RGB_NO_FIX' });
  } finally { c.shutdown(); }
});

test('node states come from the error name first and the message second', async () => {
  const probe = body => probeNode('http://localhost:3001', async () => answer(403, body));
  assert.equal((await probe({ name: 'LockedNode', error: 'x' })).status, 'locked');
  assert.equal((await probe({ error: 'Node has not been initialized (hint: call init)' })).status, 'uninitialized');
  assert.equal((await probe({ name: 'ChangingState', error: 'Cannot call other APIs while node is changing state' })).status, 'busy');
  assert.equal((await probe({ error: 'Node has already been unlocked' })).status, 'error');
  assert.ok(sameNode('http://127.0.0.1:3001', 'http://localhost:3001/'));
  assert.ok(!sameNode('http://localhost:3001', 'http://localhost:3002'));
  assert.equal(fixCommand('unlock', { nodeUrl: 'http://localhost:3001' }, "/home/o'neil/kaleido"), `'/home/o'\\''neil/kaleido' --node-url http://localhost:3001 node unlock`);
});
