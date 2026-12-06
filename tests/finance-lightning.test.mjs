import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bech32 } from "@scure/base";
import { executeProposal, financeStatus, prepareProposal, reconcileProposal, setFinancePolicy } from "../src/finance/engine.mjs";
import { createLightningRail, defaultFeeLimitSats } from "../src/finance/rails/lightning.mjs";
import { createRails, isBolt11 } from "../src/finance/rails/index.mjs";
import { decodeBolt11 } from "../src/lightning/bolt11.mjs";

const intWords = (value, length) => Array.from({ length }, (_, i) => Math.floor(value / 32 ** (length - 1 - i)) % 32);
const tag = (type, words) => [type, ...intWords(words.length, 2), ...words];

function invoice({ prefix = "lntbs", amount = "10u", hash = "ab".repeat(32), timestamp = Math.floor(Date.now() / 1000), expiry = 3600 } = {}) {
  const words = [...intWords(timestamp, 7), ...tag(1, bech32.toWords(Buffer.from(hash, "hex"))), ...tag(6, intWords(expiry, 4)), ...new Array(104).fill(0)];
  return bech32.encode(prefix + amount, words, false);
}

function setup(t, { network = "signet" } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "bitcode-ln-"));
  const old = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(base, "home");
  const root = path.join(base, "project");
  mkdirSync(root);
  t.after(() => { if (old === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = old; rmSync(base, { recursive: true, force: true }); });
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 500, minReserveSats: 1_000 }, { root });
  const calls = { pay: [] };
  const node = {
    getInfo: async () => ({ identity_pubkey: "02" + "11".repeat(32), chains: [{ chain: "bitcoin", network }] }),
    decodePayReq: async req => ({ payment_hash: "ab".repeat(32), num_satoshis: "1000", destination: "03" + "22".repeat(32), description: "coffee" }),
    channelBalance: async () => ({ local_balance: { sat: "50000" } }),
    payInvoice: async args => { calls.pay.push(args); return { result: { status: "SUCCEEDED", payment_hash: "ab".repeat(32), fee_sat: "3", payment_preimage: "cd".repeat(32) } }; },
    listPayments: async () => ({ payments: [{ payment_hash: "ab".repeat(32), status: "SUCCEEDED", fee_msat: "3000", payment_preimage: "cd".repeat(32) }] }),
  };
  return { root, node, calls, rail: createLightningRail({ lndImpl: node }) };
}

test("a Lightning invoice becomes a proposal with an approved fee maximum, then pays once", async t => {
  const x = setup(t);
  const proposal = await prepareProposal(x.rail, {}, { invoice: invoice() }, { root: x.root });
  assert.equal(proposal.rail, "lightning");
  assert.equal(proposal.amountSats, 1_000);
  assert.equal(proposal.feeLimitSats, defaultFeeLimitSats(1_000, { maxFeeSats: 500 }));
  assert.equal(proposal.to, "03" + "22".repeat(32));
  let reviewed;
  const result = await executeProposal({ lightning: x.rail }, {}, proposal.id, { root: x.root, approve: p => { reviewed = p; return true; } });
  assert.equal(reviewed.feeLimitSats, proposal.feeLimitSats);
  assert.deepEqual(result, { status: "confirmed", id: proposal.id, rail: "lightning", feePaidSats: 3, preimage: "cd".repeat(32) });
  assert.equal(x.calls.pay.length, 1);
  assert.equal(x.calls.pay[0].feeLimitSat, proposal.feeLimitSats);
  await assert.rejects(executeProposal({ lightning: x.rail }, {}, proposal.id, { root: x.root, approve: () => true }), /confirmed/);
  await assert.rejects(prepareProposal(x.rail, {}, { invoice: invoice() }, { root: x.root }), /already has an open or paid proposal/);
});

test("invoices without an amount, for another network, mainnet nodes and expired invoices are refused", async t => {
  const x = setup(t);
  await assert.rejects(prepareProposal(x.rail, {}, { invoice: invoice({ amount: "" }) }, { root: x.root }), /whole amount/);
  await assert.rejects(prepareProposal(x.rail, {}, { invoice: invoice({ prefix: "lntb" }) }, { root: x.root }), /invoice is for testnet, the node is on signet/);
  await assert.rejects(prepareProposal(x.rail, {}, { invoice: invoice({ timestamp: Math.floor(Date.now() / 1000) - 7200 }) }, { root: x.root }), /expired/);
  await assert.rejects(prepareProposal(x.rail, {}, { invoice: invoice(), maxFeeSats: 501 }, { root: x.root }), /fee exceeds/);
  const mainnet = setup(t, { network: "mainnet" });
  await assert.rejects(prepareProposal(mainnet.rail, {}, { invoice: invoice({ prefix: "lnbc" }) }, { root: mainnet.root }), /test networks/);
  const forged = { ...x.node, decodePayReq: async () => ({ payment_hash: "ff".repeat(32), num_satoshis: "1000", destination: "03" }) };
  await assert.rejects(prepareProposal(createLightningRail({ lndImpl: forged }), {}, { invoice: invoice() }, { root: x.root }), /decoded a different invoice/);
});

test("a failed payment releases the budget, an in-flight one stays reserved until reconciled", async t => {
  const x = setup(t);
  const failing = createLightningRail({ lndImpl: { ...x.node, payInvoice: async () => ({ result: { status: "FAILED", failure_reason: "FAILURE_REASON_NO_ROUTE" } }) } });
  const first = await prepareProposal(failing, {}, { invoice: invoice() }, { root: x.root });
  assert.deepEqual(await executeProposal({ lightning: failing }, {}, first.id, { root: x.root, approve: () => true }), { status: "failed", id: first.id, rail: "lightning", failureReason: "FAILURE_REASON_NO_ROUTE" });
  const stuck = createLightningRail({ lndImpl: { ...x.node, payInvoice: async () => { throw new Error("timeout calling lnd"); } } });
  const second = await prepareProposal(stuck, {}, { invoice: invoice() }, { root: x.root });
  await assert.rejects(executeProposal({ lightning: stuck }, {}, second.id, { root: x.root, approve: () => true }), new RegExp(`outcome unknown for ${"ab".repeat(32)}`));
  assert.equal(financeStatus({ root: x.root }).proposals.find(p => p.id === second.id).status, "unknown");
  const reconciled = await reconcileProposal({ lightning: x.rail }, {}, second.id, { root: x.root });
  assert.equal(reconciled.status, "confirmed");
  assert.equal(reconciled.feePaidSats, 3);
});

test("a fee above the approved maximum is reported as a mismatch, not a success", async t => {
  const x = setup(t);
  const greedy = createLightningRail({ lndImpl: { ...x.node, payInvoice: async () => ({ result: { status: "SUCCEEDED", payment_hash: "ab".repeat(32), fee_sat: "400" } }) } });
  const proposal = await prepareProposal(greedy, {}, { invoice: invoice() }, { root: x.root });
  await assert.rejects(executeProposal({ lightning: greedy }, {}, proposal.id, { root: x.root, approve: () => true }), /above the approved maximum/);
  assert.equal(financeStatus({ root: x.root }).proposals[0].status, "unknown");
});

test("BOLT11 amounts are exact integers of millisatoshi", () => {
  assert.equal(decodeBolt11(invoice({ amount: "10u" })).amountMsat, 1_000_000);
  assert.equal(decodeBolt11(invoice({ amount: "2500n" })).amountMsat, 250_000);
  assert.equal(decodeBolt11(invoice({ amount: "10p" })).amountMsat, 1);
  assert.throws(() => decodeBolt11(invoice({ amount: "15p" })), /multiple of 10/);
});

test("rails are chosen by the payment target", () => {
  assert.equal(isBolt11(invoice()), true);
  assert.equal(isBolt11("lightning:" + invoice()), true);
  assert.equal(isBolt11("tb1qexampleaddress"), false);
  assert.deepEqual(Object.keys(createRails()), ["bitcoin", "lightning", "cashu", "rgb"]);
});
