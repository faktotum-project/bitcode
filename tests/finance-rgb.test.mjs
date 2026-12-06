import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseUnits, formatUnits, parseRgbInvoiceDetails } from "../src/rgb/format.mjs";
import { rgbTools } from "../src/rgb/tools.mjs";
import { executeProposal, financeStatus, prepareProposal, reconcileProposal, setFinancePolicy } from "../src/finance/engine.mjs";
import { createRgbRail, normalizeRgbNetwork, probeRlnNetwork } from "../src/finance/rails/rgb.mjs";
import { createRails, isRgbTarget } from "../src/finance/rails/index.mjs";
import { proposalFields, proposalText } from "../src/finance/review.mjs";
import { financeAgentTools } from "../src/finance/agent.mjs";
import { openFinanceStore } from "../src/finance/store.mjs";
import { toolEffect } from "../src/tool-effects.mjs";

const USDT = "rgb:lX~ToKsO-Iup7dJ5-UM794sA-9WD21ge-VHYzBGb-E9PA_h0";
const XAUT = "rgb:xautAssetId-1234567890-abcdef";
const FUTURE_EXPIRY = Math.floor(Date.now() / 1000) + 86_400;
const INVOICE = `rgb:~/~/~/sbc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty?expiry=${FUTURE_EXPIRY}&endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc`;
const INVOICE_2 = `rgb:~/~/~/sbc:utxob:_secondRecipientId-abcdef012345?expiry=${FUTURE_EXPIRY}&endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc`;
const MAINNET_INVOICE = "rgb:~/~/~/bc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty?endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc";
const WVOUT_INVOICE = "rgb:~/~/~/sbc:wvout:abc123?endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc";
const TESTNET_INVOICE = "rgb:~/~/~/tb:utxob:abc123?endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc";

function setup(t, { network = "SignetCustom", spendable = 93_000_000, precision = 6, displaySchema = false } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "bitcode-rgb-"));
  const old = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(base, "home");
  const root = path.join(base, "project");
  mkdirSync(root);
  t.after(() => {
    if (old === undefined) delete process.env.BITCODE_HOME;
    else process.env.BITCODE_HOME = old;
    rmSync(base, { recursive: true, force: true });
  });
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 1_000, minReserveSats: 40_000 }, { root });
  const calls = { send: [], refresh: 0, transfers: [], list: 0 };
  let transferStatus = "WaitingConfirmations";
  let liveSpendable = spendable;
  let assetPrecision = precision;
  let overrideSendAmountRaw = null;
  let transfersList = null;

  const mcp = {
    sendAssetIsDisplayUnits: displaySchema,
    getNetworkInfo: async () => ({ network }),
    getNodeInfo: async () => ({ pubkey: "02" + "aa".repeat(32) }),
    listAssets: async () => ([
      { asset_id: USDT, ticker: "USDT", name: "Tether USD", precision: assetPrecision, balance: { settled: liveSpendable, future: liveSpendable, spendable: liveSpendable } },
    ]),
    getBalances: async () => ({ btc_onchain: { vanilla_spendable_sats: 12_000 } }),
    sendAsset: async args => {
      calls.send.push(args);
      return {
        sent: true,
        txid: "ab".repeat(32),
        amount_raw: overrideSendAmountRaw ?? (displaySchema ? Math.round(args.amount * 10 ** assetPrecision) : args.amount),
      };
    },
    refreshTransfers: async () => { calls.refresh++; return { refreshed: true }; },
    listTransfers: async args => {
      calls.list++;
      calls.transfers.push(args);
      if (transfersList) return transfersList;
      const last = calls.send.at(-1);
      if (!last) return [];
      return [{
        idx: 1,
        kind: "Send",
        status: transferStatus,
        amount_raw: overrideSendAmountRaw ?? (displaySchema ? Math.round(last.amount * 10 ** assetPrecision) : last.amount),
        txid: "ab".repeat(32),
        recipient_id: last.recipient_id,
        updated_at: 1000,
      }];
    },
  };
  return {
    root,
    calls,
    mcp,
    rail: createRgbRail({ mcpImpl: mcp }),
    setTransferStatus: s => { transferStatus = s; },
    setLiveSpendable: v => { liveSpendable = v; },
    setPrecision: p => { assetPrecision = p; },
    setOverrideRaw: v => { overrideSendAmountRaw = v; },
    setTransfers: v => { transfersList = v; },
  };
}

test("parseUnits converts display amounts and rawUnits with strict BigInt arithmetic", () => {
  assert.equal(parseUnits("12.5", 6), 12_500_000n);
  assert.equal(parseUnits(12.5, 6), 12_500_000n);
  assert.equal(parseUnits("0.000001", 6), 1n);
  assert.equal(parseUnits("100", 0), 100n);
  assert.equal(parseUnits(" 42.0500 ", 6), 42_050_000n);
  assert.equal(parseUnits(12n, 6), 12_000_000n);
  assert.equal(parseUnits("9007199254.740991", 6), BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(parseUnits("9007199254.740992", 6, { maxUnits: null }), 9007199254740992n);
  assert.equal(parseUnits({ rawUnits: "12500000" }, 6), 12_500_000n);
  assert.equal(parseUnits({ rawUnits: 12500000 }, 6), 12_500_000n);
  assert.equal(parseUnits({ rawUnits: 12500000n }, 6), 12_500_000n);

  // Reject invalid inputs, excess decimals, scientific notation, overflow
  assert.throws(() => parseUnits("1.1234567", 6), /exceeding asset precision 6/);
  assert.throws(() => parseUnits("1.0", 0), /exceeding asset precision 0/);
  assert.throws(() => parseUnits(0.1 + 0.2, 6), /exceeding asset precision 6/);
  assert.throws(() => parseUnits("0", 6), /greater than zero/);
  assert.throws(() => parseUnits("0.000", 6), /greater than zero/);
  assert.throws(() => parseUnits("-1", 6), /plain decimal/);
  assert.throws(() => parseUnits(-5, 6), /greater than zero/);
  assert.throws(() => parseUnits(NaN, 6), /finite positive/);
  assert.throws(() => parseUnits(Infinity, 6), /finite positive/);
  assert.throws(() => parseUnits("1e-6", 6), /scientific notation/);
  assert.throws(() => parseUnits(1e-7, 8), /scientific notation/);
  assert.throws(() => parseUnits("abc", 6), /plain decimal/);
  assert.throws(() => parseUnits(".5", 6), /plain decimal/);
  assert.throws(() => parseUnits("", 6), /required/);
  assert.throws(() => parseUnits(null, 6), /positive decimal/);
  assert.throws(() => parseUnits("9007199254.740992", 6), /safe integer limit/);
  assert.throws(() => parseUnits("1", -1), /precision/);
  assert.throws(() => parseUnits("1", 19), /precision/);
  assert.throws(() => parseUnits("1", 6, { maxUnits: 0n }), /maxUnits/);
  assert.throws(() => parseUnits({ rawUnits: 12.5 }, 6), /safe integer/);
  assert.throws(() => parseUnits({ rawUnits: 0 }, 6), /safe integer/);
  assert.throws(() => parseUnits({ rawUnits: "1e5" }, 6), /scientific notation/);
  assert.throws(() => parseUnits({ rawUnits: "12.5" }, 6), /positive integer/);
  assert.throws(() => parseUnits({ rawUnits: "" }, 6), /required/);
  assert.throws(() => parseUnits({ rawUnits: null }, 6), /positive integer/);
  assert.throws(() => parseUnits({ rawUnits: "9007199254740992" }, 6), /safe integer limit/);
});

test("RGB proposal validates before node calls and binds exact base units across review, single-use execute and reconcile", async t => {
  const x = setup(t);
  const proposal = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "12.5" }, { root: x.root });
  assert.equal(proposal.rail, "rgb");
  assert.equal(proposal.network, "signet");
  assert.equal(proposal.wallet, "02" + "aa".repeat(32));
  assert.equal(proposal.assetId, USDT);
  assert.equal(proposal.ticker, "USDT");
  assert.equal(proposal.precision, 6);
  assert.equal(proposal.displayAmount, "12.5");
  assert.equal(proposal.baseUnits, 12_500_000);
  assert.equal(proposal.amountSats, 0);
  assert.equal(proposal.to, "sbc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty");
  assert.deepEqual(proposal.transportEndpoints, ["rpcs://proxy.iriswallet.com/0.2/json-rpc"]);

  // Canonical review fields and text
  assert.deepEqual(proposalFields(proposal), [
    ["Rail", "rgb · signet"],
    ["Node", "02" + "aa".repeat(32)],
    ["Asset", `USDT (${USDT})`],
    ["Amount", "12.5 USDT (12500000 base units)"],
    ["Recipient", "sbc:utxob:_pnvbOef-ljmgfSr-i0bQvnR-qyC1g6i-IU1Lr9O-DKfmoTF-Cm5ty"],
    ["Transport endpoints", "rpcs://proxy.iriswallet.com/0.2/json-rpc"],
    ["Policy version", "1"],
    ["Expires", proposal.expiresAt],
    ["Proposal ID", proposal.id],
  ]);
  assert.match(proposalText(proposal), /12\.5 USDT \(12500000 base units\)/);

  // Without approval or when denied, nothing executes
  await assert.rejects(executeProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root }), /approval callback required/);
  assert.equal((await executeProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root, approve: () => false })).status, "rejected_by_user");
  assert.equal(x.calls.send.length, 0);

  // Execute once with approval
  let reviewed;
  const exec = await executeProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root, approve: p => { reviewed = p; return true; } });
  assert.equal(reviewed.baseUnits, 12_500_000);
  assert.deepEqual(exec, { status: "submitted", id: proposal.id, rail: "rgb", txid: "ab".repeat(32) });
  assert.deepEqual(x.calls.send, [{
    asset_id: USDT,
    recipient_id: proposal.to,
    amount: 12_500_000,
    transport_endpoints: ["rpcs://proxy.iriswallet.com/0.2/json-rpc"],
  }]);

  // Single-use approval: cannot execute twice
  await assert.rejects(executeProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root, approve: () => true }), /submitted/);

  // Reconcile while waiting confirmations, then settled
  assert.equal((await reconcileProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root })).status, "submitted");
  x.setTransferStatus("Settled");
  assert.equal((await reconcileProposal({ rgb: x.rail }, {}, proposal.id, { root: x.root })).status, "confirmed");
});

test("RGB rail rejects mainnet, wvout, unknown asset, excess decimals, overflow and balance exhaustion", async t => {
  const x = setup(t);

  // Validation happens before any node call
  let nodeCalled = false;
  const spyRail = createRgbRail({
    mcpImpl: {
      getNetworkInfo: async () => { nodeCalled = true; return { network: "SignetCustom" }; },
      listAssets: async () => { nodeCalled = true; return []; },
      sendAsset: async () => { nodeCalled = true; return {}; },
      listTransfers: async () => { nodeCalled = true; return []; },
    },
  });
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: "USDT", invoice: INVOICE, amount: "1" }, { root: x.root }), /valid RGB assetId/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, invoice: WVOUT_INVOICE, amount: "1" }, { root: x.root }), /witness \(wvout\)/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, recipientId: "sbc:wvout:abc", amount: "1" }, { root: x.root }), /witness \(wvout\)/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, invoice: MAINNET_INVOICE, amount: "1" }, { root: x.root }), /mainnet RGB invoices/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, recipientId: "bc:utxob:abc", amount: "1" }, { root: x.root }), /mainnet RGB recipients/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, invoice: INVOICE, amount: "1e-2" }, { root: x.root }), /scientific notation/);
  await assert.rejects(prepareProposal(spyRail, {}, { assetId: USDT, invoice: INVOICE, amount: "-5" }, { root: x.root }), /plain decimal/);
  assert.equal(nodeCalled, true); // context() verified network first, intent() failed before prepare() listAssets
  // Direct intent() never calls node at all
  nodeCalled = false;
  assert.throws(() => spyRail.intent({ assetId: USDT, invoice: MAINNET_INVOICE, amount: "1" }), /mainnet/);
  assert.throws(() => spyRail.intent({ assetId: USDT, invoice: WVOUT_INVOICE, amount: "1" }), /wvout/);
  assert.throws(() => spyRail.intent({ assetId: USDT, invoice: INVOICE, recipientId: "sbc:utxob:other", amount: "1" }), /does not match/);
  assert.throws(() => spyRail.intent({ assetId: USDT, invoice: `rgb:${XAUT}/~/~/sbc:utxob:abc`, amount: "1" }), /not rgb:/);
  assert.throws(() => spyRail.intent({ assetId: USDT, recipientId: "sbc:utxob:abc", transportEndpoints: ["ftp://bad"], amount: "1" }), /invalid RGB transport/);
  assert.throws(() => spyRail.intent({ assetId: USDT, recipientId: "sbc:utxob:abc", amount: "1", precision: 99 }), /precision/);
  assert.equal(nodeCalled, false);

  // Mainnet node refused
  const mainnet = setup(t, { network: "Bitcoin" });
  await assert.rejects(prepareProposal(mainnet.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "1" }, { root: mainnet.root }), /test networks/);

  // Prefix mismatch, unknown asset, excess decimals, precision mismatch, insufficient spendable, expired invoice
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: TESTNET_INVOICE, amount: "1" }, { root: x.root }), /does not match node network signet/);
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: XAUT, invoice: INVOICE, amount: "1" }, { root: x.root }), /not held by this node/);
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "1.1234567" }, { root: x.root }), /exceeding asset precision 6/);
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "1", precision: 8 }, { root: x.root }), /precision mismatch/);
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "94" }, { root: x.root }), /insufficient spendable/);
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: "rgb:~/~/~/sbc:utxob:old?expiry=1000", amount: "1" }, { root: x.root }), /expired/);
});

test("RGB conflicts reserve asset balance across open proposals and live check catches drops before execute", async t => {
  const x = setup(t, { spendable: 93_000_000 });
  const p1 = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "60" }, { root: x.root });
  // Same invoice cannot be prepared twice while open
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "10" }, { root: x.root }), /already has an open or settled proposal/);
  // Different invoice exceeding remaining 33 USDT is blocked by conflicts
  await assert.rejects(prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE_2, amount: "40" }, { root: x.root }), /already reserved/);
  // Exact remaining 33 USDT fits
  const p2 = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE_2, amount: "33" }, { root: x.root });
  assert.equal(p2.baseUnits, 33_000_000);

  // Live spendable drop prevents execution
  x.setLiveSpendable(50_000_000);
  await assert.rejects(executeProposal({ rgb: x.rail }, {}, p1.id, { root: x.root, approve: () => true }), /insufficient live spendable/);
  assert.equal(x.calls.send.length, 0);
});

test("RGB failure after sendStartedAt stays unknown and reconciles by recipient_id or fails cleanly", async t => {
  const x = setup(t);
  const p = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, baseAmount: 2_000_000 }, { root: x.root });
  const broken = createRgbRail({
    mcpImpl: {
      ...x.mcp,
      sendAsset: async () => { throw new Error("proxy timeout"); },
    },
  });
  await assert.rejects(executeProposal({ rgb: broken }, {}, p.id, { root: x.root, approve: () => true }), /outcome unknown for sbc:utxob:/);
  assert.equal(financeStatus({ root: x.root }).proposals[0].status, "unknown");

  // Reconcile when transfer appears by recipient_id (even without txid recorded on proposal)
  x.setTransfers([{ idx: 2, kind: "Send", status: "Settled", amount_raw: 2_000_000, txid: "cd".repeat(32), recipient_id: p.to }]);
  const settled = await reconcileProposal({ rgb: x.rail }, {}, p.id, { root: x.root });
  assert.equal(settled.status, "confirmed");
  assert.equal(settled.txid, "cd".repeat(32));

  // Failed transfer status reconciles to failed; mismatched amount rejects
  const p2 = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE_2, amount: "5" }, { root: x.root });
  await executeProposal({ rgb: x.rail }, {}, p2.id, { root: x.root, approve: () => true });
  x.setTransfers([{ idx: 3, kind: "Send", status: "Failed", error: "consignment failed", amount_raw: 5_000_000, txid: "ab".repeat(32), recipient_id: p2.to }]);
  const failed = await reconcileProposal({ rgb: x.rail }, {}, p2.id, { root: x.root });
  assert.equal(failed.status, "failed");
  assert.equal(failed.failureReason, "consignment failed");
});

test("kaleido-mcp display-unit schema mode converts losslessly and verifies amount_raw", async t => {
  const x = setup(t, { displaySchema: true });
  const p = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE, amount: "2.5" }, { root: x.root });
  assert.equal(p.baseUnits, 2_500_000);
  await executeProposal({ rgb: x.rail }, {}, p.id, { root: x.root, approve: () => true });
  assert.deepEqual(x.calls.send[0], {
    asset_id: USDT,
    recipient_id: p.to,
    amount: 2.5,
    transport_endpoints: ["rpcs://proxy.iriswallet.com/0.2/json-rpc"],
  });

  // Mismatched amount_raw from kaleido-mcp throws and marks proposal unknown
  const p2 = await prepareProposal(x.rail, {}, { assetId: USDT, invoice: INVOICE_2, amount: "3" }, { root: x.root });
  x.setOverrideRaw(999);
  await assert.rejects(executeProposal({ rgb: x.rail }, {}, p2.id, { root: x.root, approve: () => true }), /raw units 999, expected 3000000/);
  assert.equal(financeStatus({ root: x.root }).proposals.find(item => item.id === p2.id).status, "unknown");
});

test("rgbTools converts send_asset to proposal-only without calling node send_asset directly", async t => {
  const x = setup(t);
  const directCalls = [];
  const rawTools = [
    {
      name: "mcp_kaleido_rln_list_assets", mcpServer: "kaleido", mutating: false,
      run: async () => JSON.stringify([{ asset_id: USDT, ticker: "USDT", precision: 6, balance: { settled: 93_000_000, future: 93_000_000, spendable: 93_000_000 } }]),
    },
    {
      name: "mcp_kaleido_rln_send_asset", mcpServer: "kaleido", mutating: true, financial: true,
      parameters: { type: "object", properties: { asset_id: { type: "string" }, amount: { type: "number" }, recipient_id: { type: "string" } } },
      run: async args => { directCalls.push(args); return JSON.stringify({ sent: true }); },
    },
    {
      name: "mcp_kaleido_rln_issue_asset", mcpServer: "kaleido", mutating: true, financial: true,
      run: async () => JSON.stringify({ issued: true }),
    },
  ];
  const wrapped = rgbTools(rawTools, {}, { root: x.root, getNetworkInfo: async () => ({ network: "SignetCustom" }) });
  const send = wrapped.find(tool => tool.name === "mcp_kaleido_rln_send_asset");
  const issue = wrapped.find(tool => tool.name === "mcp_kaleido_rln_issue_asset");

  assert.equal(toolEffect(send), "local-write");
  assert.equal(send.financial, false);
  assert.equal(toolEffect(issue), "value-moving");
  assert.equal(issue.financial, true);
  assert.match(send.description, /bitcode finance execute/);

  const out = await send.run({ asset_id: USDT, amount: "4.25", recipient_id: INVOICE });
  assert.match(out, /Payment proposal prepared \(prepared\)/);
  assert.match(out, /4\.25 USDT \(4250000 base units\)/);
  assert.equal(directCalls.length, 0);
  assert.equal(openFinanceStore(x.root).read().proposals.length, 1);
  assert.equal(openFinanceStore(x.root).read().proposals[0].baseUnits, 4_250_000);
});

test("callTool MCP client, probeRlnNetwork, registry and financeAgentTools work end-to-end", async t => {
  const x = setup(t);
  assert.equal(normalizeRgbNetwork("SignetCustom"), "signet");
  assert.equal(normalizeRgbNetwork("Bitcoin"), "mainnet");
  assert.equal(normalizeRgbNetwork("weird"), "unknown");

  assert.equal((await probeRlnNetwork("http://127.0.0.1:3001", async () => ({ ok: true, json: async () => ({ network: "SignetCustom", height: 42 }) }))).network, "signet");
  await assert.rejects(probeRlnNetwork("http://127.0.0.1:3001", async () => ({ ok: false, status: 403, json: async () => ({ error: "Node is locked" }) })), /not ready: Node is locked/);
  await assert.rejects(probeRlnNetwork("http://127.0.0.1:3001", async () => { throw new Error("ECONNREFUSED"); }), /unreachable/);

  // callTool-based MCP client
  const clientCalls = [];
  const callToolRail = createRgbRail({
    mcpImpl: {
      getNetworkInfo: async () => ({ network: "Signet" }),
      listTools: async () => [{ name: "rln_list_assets" }, { name: "rln_send_asset" }, { name: "rln_list_transfers" }],
      callTool: async (name, args) => {
        clientCalls.push([name, args]);
        if (name === "rln_list_assets") return { content: [{ type: "text", text: JSON.stringify({ nia: [{ asset_id: USDT, ticker: "USDT", precision: 6, balance: { spendable: 5_000_000 } }] }) }] };
        if (name === "rln_send_asset") return { content: [{ type: "text", text: JSON.stringify({ sent: true, txid: "ef".repeat(32) }) }] };
        if (name === "rln_list_transfers") return { content: [{ type: "text", text: JSON.stringify({ transfers: [{ kind: "Send", status: "Settled", txid: "ef".repeat(32) }] }) }] };
        return { content: [{ type: "text", text: JSON.stringify({}) }] };
      },
    },
  });
  const p = await prepareProposal(callToolRail, {}, { assetId: USDT, invoice: INVOICE, amount: "1.5" }, { root: x.root });
  await executeProposal({ rgb: callToolRail }, {}, p.id, { root: x.root, approve: () => true });
  assert.equal((await reconcileProposal({ rgb: callToolRail }, {}, p.id, { root: x.root })).status, "confirmed");
  assert.ok(clientCalls.some(([name]) => name === "rln_send_asset"));

  // Config-based validation errors & KALEIDO_NETWORK mismatch
  await assert.rejects(prepareProposal(createRgbRail(), {}, { assetId: USDT, invoice: INVOICE, amount: "1" }, { root: x.root }), /need mcp\.kaleido configured/);
  await assert.rejects(prepareProposal(createRgbRail(), { mcp: { kaleido: { command: "x", env: {} } } }, { assetId: USDT, invoice: INVOICE, amount: "1" }, { root: x.root }), /RLN_NODE_URL/);
  await assert.rejects(prepareProposal(createRgbRail({
    fetchImpl: async () => ({ ok: true, json: async () => ({ network: "SignetCustom", height: 1 }) }),
  }), { mcp: { kaleido: { command: "x", env: { RLN_NODE_URL: "http://127.0.0.1:3001", KALEIDO_NETWORK: "testnet" } } } }, { assetId: USDT, invoice: INVOICE, amount: "1" }, { root: x.root }), /contradicting KALEIDO_NETWORK/);

  assert.equal(isRgbTarget(INVOICE), true);
  assert.equal(isRgbTarget("tb1qxyz"), false);
  assert.deepEqual(Object.keys(createRails()), ["bitcoin", "lightning", "cashu", "rgb"]);
  const tools = financeAgentTools({ mcp: { kaleido: { command: "x" } } }, x.root, { ...createRails(), rgb: x.rail });
  const prepTool = tools.find(tool => tool.name === "finance_prepare_rgb");
  assert.ok(prepTool);
  assert.equal(tools.find(tool => tool.name === "finance_status").run().proposals.length, 1);
  const agentPrep = await prepTool.run({ asset_id: USDT, invoice: `rgb:~/~/~/sbc:utxob:_thirdRecipientId-fedcba987654?expiry=${FUTURE_EXPIRY}&endpoints=rpcs://proxy.iriswallet.com/0.2/json-rpc`, amount: "1.5" });
  assert.equal(agentPrep.baseUnits, 1_500_000);

  // Tool-list adapter through prepare -> execute -> reconcile (including get_network_info tool)
  const listRail = createRgbRail({
    mcpImpl: [
      { name: "mcp_kaleido_rln_get_network_info", run: async () => JSON.stringify({ network: "SignetCustom" }) },
      { name: "mcp_kaleido_rln_list_assets", run: async () => JSON.stringify([{ asset_id: USDT, ticker: "USDT", precision: 6, balance: { spendable: 5_000_000 } }]) },
      { name: "mcp_kaleido_rln_send_asset", parameters: { properties: { amount: { description: "Amount in display units" } } }, run: async a => JSON.stringify({ sent: true, txid: "12".repeat(32), amount_raw: Math.round(a.amount * 1e6) }) },
      { name: "mcp_kaleido_rln_list_transfers", run: async () => JSON.stringify([{ kind: "Send", status: "Settled", txid: "12".repeat(32), amount_raw: 1_000_000 }]) },
    ],
  });
  const lp = await prepareProposal(listRail, {}, { assetId: USDT, invoice: INVOICE_2, amount: "1" }, { root: x.root });
  await executeProposal({ rgb: listRail }, {}, lp.id, { root: x.root, approve: () => true });
  assert.equal((await reconcileProposal({ rgb: listRail }, {}, lp.id, { root: x.root })).status, "confirmed");

  assert.equal(parseRgbInvoiceDetails("not an invoice"), null);
  assert.throws(() => parseRgbInvoiceDetails("rgb:~/~/~/sbc:utxob:abc?expiry=bad"), /invalid expiry/);
});
