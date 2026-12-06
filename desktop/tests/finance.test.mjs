import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFinance, GENESIS, classify } from '../core/finance.mjs';
import { createController } from '../core/controller.mjs';
import { setFinancePolicy } from '../../src/finance/engine.mjs';
import { createRails } from '../../src/finance/rails/index.mjs';

const genesisOf = (map, name) => Object.entries(map).find(([, n]) => n === name)[0];
// Fake Esplora/mint: the backend's answers decide the environment, not config.
function setup({ bitcoin = {}, chain = 'signet', cashu = {}, liquidChain = 'liquidtestnet' } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'bitcode-fin-'));
  let cfg = { bitcoin, cashu, liquid: { network: 'testnet' } };
  const fetchImpl = async url => {
    if (url.includes('liquid')) return url.endsWith('/block-height/0') ? genesisOf(GENESIS.liquid, liquidChain) : url.endsWith('/tip/height') ? '100' : [];
    if (url.endsWith('/v1/info')) return { name: 'Test mint', version: 'cdk', nuts: { 4: {}, 5: {} } };
    if (url.endsWith('/block-height/0')) return genesisOf(GENESIS.bitcoin, chain);
    if (url.endsWith('/blocks/tip/height')) return '325000';
    throw new Error(`unexpected ${url}`);
  };
  const f = createFinance({ home, configImpl: () => cfg, saveConfigImpl: next => { cfg = next; }, fetchImpl });
  return { f, home, cfg: () => cfg };
}

test('environment is proven by the genesis block, never by the configured name', async () => {
  assert.equal(classify('signet'), 'test'); assert.equal(classify('mainnet'), 'production'); assert.equal(classify('weird'), 'unknown');
  const ok = await setup({ bitcoin: { network: 'signet' } }).f.methods['finance.verify']({ protocol: 'bitcoin' });
  assert.equal(ok.environment, 'test'); assert.equal(ok.network, 'signet');
  // "signet" in config but the backend serves mainnet → unknown, and no spend path.
  const lie = setup({ bitcoin: { network: 'signet' }, chain: 'mainnet' });
  const v = await lie.f.methods['finance.verify']({ protocol: 'bitcoin' });
  assert.equal(v.environment, 'unknown'); assert.ok(v.evidence.some(e => e.source === 'mismatch'));
  await assert.rejects(lie.f.methods['finance.bitcoin.prepare']({ to: 'tb1q', amountSats: 1000 }), { code: 'ENV_UNVERIFIED' });
  await assert.rejects(lie.f.methods['finance.bitcoin.createWallet'](), { code: 'ENV_UNVERIFIED' });
});

test('production is read-only in the backend, whatever the UI shows', async () => {
  const { f } = setup({ bitcoin: { network: 'mainnet' }, chain: 'mainnet' });
  assert.equal((await f.methods['finance.verify']({ protocol: 'bitcoin' })).environment, 'production');
  for (const call of [() => f.methods['finance.bitcoin.prepare']({ to: 'bc1q', amountSats: 1000 }), () => f.methods['finance.bitcoin.createWallet'](),
    () => f.methods['finance.bitcoin.policy']({ maxPaymentSats: 1, dailyLimitSats: 1, maxFeeSats: 1, minReserveSats: 0 })])
    await assert.rejects(call(), { code: 'ENV_READ_ONLY' });
  const liquid = await f.methods['finance.verify']({ protocol: 'liquid' });
  assert.equal(liquid.environment, 'test');
});

test('execution needs a human origin and the exact proposal id the human confirmed', async () => {
  const { f } = setup({ bitcoin: { network: 'signet' } });
  await assert.rejects(f.methods['finance.bitcoin.execute']({ proposalId: 'a', confirmedId: 'a' }, 'worker'), { code: 'FORBIDDEN_ORIGIN' });
  await assert.rejects(f.methods['finance.bitcoin.execute']({ proposalId: 'a', confirmedId: 'b' }, 'ui:1'), { code: 'APPROVAL_DIGEST_MISMATCH' });
  const c = createController({ home: mkdtempSync(path.join(tmpdir(), 'bitcode-fin-c-')), config: {}, sandbox: { available: true } });
  await assert.rejects(f.methods['finance.lightning.execute']({ proposalId: 'a', confirmedId: 'a' }, 'worker'), { code: 'FORBIDDEN_ORIGIN' });
  await assert.rejects(f.methods['finance.lightning.execute']({ proposalId: 'a', confirmedId: 'b' }, 'ui:1'), { code: 'APPROVAL_DIGEST_MISMATCH' });
  await assert.rejects(f.methods['finance.lightning.prepare']({ invoice: 'lntbs1' }), { code: 'ENV_UNVERIFIED' });
  await assert.rejects(f.methods['finance.rgb.execute']({ proposalId: 'a', confirmedId: 'a' }, 'worker'), { code: 'FORBIDDEN_ORIGIN' });
  await assert.rejects(f.methods['finance.rgb.execute']({ proposalId: 'a', confirmedId: 'b' }, 'ui:1'), { code: 'APPROVAL_DIGEST_MISMATCH' });
  await assert.rejects(f.methods['finance.rgb.prepare']({ assetId: 'rgb:a', invoice: 'rgb:~/~/~/sbc:utxob:x', amount: '1' }), { code: 'ENV_UNVERIFIED' });
  for (const m of ['finance.bitcoin.execute', 'finance.bitcoin.prepare', 'finance.configure', 'finance.cashuAllow', 'finance.bitcoin.createWallet', 'finance.lightning.prepare', 'finance.lightning.execute', 'finance.lightning.reconcile', 'finance.cashu.prepare', 'finance.cashu.execute', 'finance.cashu.reconcile', 'finance.rgb.prepare', 'finance.rgb.execute', 'finance.rgb.reconcile'])
    await assert.rejects(c.invoke(m, {}), { code: 'FORBIDDEN_ORIGIN' }, m);
  c.shutdown();
});

test('a Cashu mint is test only when allow-listed and Lightning is a verified test node', async () => {
  const { f } = setup({ cashu: { network: 'testnet', mintUrl: 'https://mint.example' } });
  assert.equal((await f.methods['finance.verify']({ protocol: 'cashu' })).environment, 'unknown');
  await assert.rejects(f.methods['finance.cashu.prepare']({ action: 'send', amountSats: 100 }), { code: 'ENV_UNVERIFIED' });
  await f.methods['finance.cashuAllow']({ mintUrl: 'https://mint.example', allowed: true });
  const v = await f.methods['finance.verify']({ protocol: 'cashu' });
  assert.equal(v.environment, 'unknown', 'allow-list alone is not enough without a test Lightning node');
  assert.ok(v.evidence.some(e => e.source === 'lightning' && e.value === 'not connected'));
  await assert.rejects(f.methods['finance.cashu.prepare']({ action: 'send', amountSats: 100 }), { code: 'ENV_UNVERIFIED' });
});

test('verified test Cashu mint prepares proposals with review fields and executes once for human UI only', async t => {
  const lndServer = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ identity_pubkey: '02' + '11'.repeat(32), chains: [{ chain: 'bitcoin', network: 'signet' }], block_height: 100, synced_to_chain: true }));
  });
  await new Promise(resolve => lndServer.listen(0, '127.0.0.1', resolve));
  t.after(() => lndServer.close());
  const { port } = lndServer.address();

  const base = mkdtempSync(path.join(tmpdir(), 'bitcode-fin-cashu-'));
  const oldBitcodeHome = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(base, 'bitcode-home');
  const home = path.join(base, 'app-home');
  const desktopDir = path.join(home, 'desktop');
  mkdirSync(desktopDir, { recursive: true });
  t.after(() => {
    if (oldBitcodeHome === undefined) delete process.env.BITCODE_HOME;
    else process.env.BITCODE_HOME = oldBitcodeHome;
  });
  setFinancePolicy({ maxPaymentSats: 10_000, dailyLimitSats: 20_000, maxFeeSats: 500, minReserveSats: 1_000 }, { root: desktopDir });

  const emitted = [];
  const token = `cashuA${'k'.repeat(32)}`;
  const rails = createRails({
    cashuWalletImpl: { balance: async () => 50_000, send: async () => token },
    mintImpl: { info: async () => ({ name: 'Test mint', nuts: { 3: {}, 4: {}, 5: {} } }) },
  });
  const cfg = {
    cashu: { network: 'testnet', mintUrl: 'https://mint.example' },
    lightning: { lndRestUrl: `http://127.0.0.1:${port}`, lndMacaroonHex: '00' },
  };
  const f = createFinance({
    home,
    emit: (channel, payload) => emitted.push({ channel, payload }),
    configImpl: () => cfg,
    fetchImpl: async url => {
      if (url.endsWith('/v1/info')) return { name: 'Test mint', version: 'cdk', nuts: { 4: {}, 5: {} } };
      throw new Error(`unexpected ${url}`);
    },
    rails,
  });

  await f.methods['finance.cashuAllow']({ mintUrl: 'https://mint.example', allowed: true });
  const overviewBefore = await f.methods['finance.overview']({ protocol: 'cashu' });
  assert.equal(overviewBefore.env.environment, 'test');
  assert.equal(overviewBefore.canSpend, true);

  const prepared = await f.methods['finance.cashu.prepare']({ action: 'send', amountSats: 1_500 });
  assert.equal(prepared.rail, 'cashu');
  assert.equal(prepared.amountSats, 1_500);
  assert.ok(prepared.fields.some(([k, v]) => k === 'Mint' && v === 'https://mint.example'));
  assert.ok(prepared.fields.some(([k, v]) => k === 'Proposal ID' && v === prepared.id));

  await assert.rejects(f.methods['finance.cashu.execute']({ proposalId: prepared.id, confirmedId: prepared.id }, 'worker'), { code: 'FORBIDDEN_ORIGIN' });
  await assert.rejects(f.methods['finance.cashu.execute']({ proposalId: prepared.id, confirmedId: 'wrong' }, 'ui:1'), { code: 'APPROVAL_DIGEST_MISMATCH' });

  const executed = await f.methods['finance.cashu.execute']({ proposalId: prepared.id, confirmedId: prepared.id }, 'ui:1');
  assert.equal(executed.status, 'confirmed');
  assert.equal(executed.token, token);
  const execEvent = emitted.find(e => e.payload?.proposal?.status === 'confirmed');
  assert.equal(execEvent.payload.proposal.token, undefined);

  const overviewAfter = await f.methods['finance.overview']({ protocol: 'cashu' });
  assert.equal(overviewAfter.proposals.length, 1);
  assert.equal(overviewAfter.proposals[0].token, undefined);
  assert.equal(overviewAfter.proposals[0].status, 'confirmed');

  // Reconcile unknown Cashu melt through Desktop finance
  let meltQuoteStatus = 'PAID';
  const meltRails = createRails({
    cashuWalletImpl: { balance: async () => 50_000, melt: async () => { throw new Error('network lost'); } },
    mintImpl: {
      info: async () => ({ name: 'Test mint', nuts: { 5: {} } }),
      meltQuote: async () => ({ quote: 'q_desk', amount: 1000, fee_reserve: 10, expiry: Math.floor(Date.now() / 1000) + 600 }),
      meltQuoteState: async () => ({ state: meltQuoteStatus, fee_paid: 2, payment_preimage: 'aa'.repeat(32) }),
    },
  });
  const fm = createFinance({
    home,
    configImpl: () => cfg,
    fetchImpl: async url => ({ name: 'Test mint', version: 'cdk', nuts: { 5: {} } }),
    rails: meltRails,
  });
  await assert.rejects(fm.methods['finance.cashu.prepare']({ action: 'melt', invoice: 'bad' }), /invalid string length/);
  const { bech32 } = await import('@scure/base');
  const intW = (v, l) => Array.from({ length: l }, (_, i) => Math.floor(v / 32 ** (l - 1 - i)) % 32);
  const tagW = (t2, w) => [t2, ...intW(w.length, 2), ...w];
  const validInv = bech32.encode('lntb10u', [...intW(Math.floor(Date.now() / 1000), 7), ...tagW(1, bech32.toWords(Buffer.from('99'.repeat(32), 'hex'))), ...new Array(104).fill(0)], false);
  const prepMelt = await fm.methods['finance.cashu.prepare']({ action: 'melt', invoice: validInv });
  await assert.rejects(fm.methods['finance.cashu.execute']({ proposalId: prepMelt.id, confirmedId: prepMelt.id }, 'ui:1'), /outcome unknown/);
  const recMelt = await fm.methods['finance.cashu.reconcile']({ proposalId: prepMelt.id });
  assert.equal(recMelt.status, 'confirmed');
  assert.equal(recMelt.feePaidSats, 2);

  // Mainnet Cashu mint is treated as production (read-only)
  const prodFinance = createFinance({
    home,
    configImpl: () => ({ cashu: { network: 'mainnet' } }),
    fetchImpl: async () => ({ name: 'Mainnet Mint', nuts: { 4: {}, 5: {} } }),
  });
  await assert.rejects(prodFinance.methods['finance.cashu.prepare']({ action: 'send', amountSats: 100 }), { code: 'ENV_READ_ONLY' });
});

test('connection settings are validated before they reach the shared config', async () => {
  const s = setup({ bitcoin: { network: 'signet' } });
  await assert.rejects(s.f.methods['finance.configure']({ protocol: 'bitcoin', fields: { esploraUrl: 'javascript:alert(1)' } }), { code: 'INVALID_PARAMS' });
  await assert.rejects(s.f.methods['finance.configure']({ protocol: 'bitcoin', fields: { rpcPassword: 'x' } }), { code: 'INVALID_PARAMS' });
  await assert.rejects(s.f.methods['finance.configure']({ protocol: 'lightning', fields: { lndRestUrl: 'http://plain.example' } }), { code: 'INVALID_PARAMS' });
  const r = await s.f.methods['finance.configure']({ protocol: 'bitcoin', fields: { network: 'signet', esploraUrl: 'http://127.0.0.1:3002/api' } });
  assert.equal(s.cfg().bitcoin.esploraUrl, 'http://127.0.0.1:3002/api');
  assert.equal(r.localBackend, true);
});
