import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { bech32 } from "@scure/base";
import { executeProposal, financeStatus, notExecuted, prepareProposal, reconcileProposal, recoverProposal, setFinancePolicy } from "../src/finance/engine.mjs";
import { openFinanceStore } from "../src/finance/store.mjs";
import { createCashuRail, parseCashuBalanceSats } from "../src/finance/rails/cashu.mjs";
import { createRails } from "../src/finance/rails/index.mjs";
import { proposalFields, proposalText } from "../src/finance/review.mjs";
import { reviewCard } from "../src/cli-brand.mjs";
import { cashuTools } from "../src/cashu/tools.mjs";
import { financeAgentTools } from "../src/finance/agent.mjs";
import { redactSecrets } from "../src/secrets.mjs";

const run = promisify(execFile);
const raceFixture = fileURLToPath(new URL("./fixtures/cashu-race.mjs", import.meta.url));
const intWords = (value, length) => Array.from({ length }, (_, i) => Math.floor(value / 32 ** (length - 1 - i)) % 32);
const tag = (type, words) => [type, ...intWords(words.length, 2), ...words];

function invoice({ prefix = "lntb", amount = "50u", hash = "ab".repeat(32), timestamp = Math.floor(Date.now() / 1000), expiry = 3600, description = "ecash coffee" } = {}) {
  const words = [
    ...intWords(timestamp, 7),
    ...tag(1, bech32.toWords(Buffer.from(hash, "hex"))),
    ...tag(13, bech32.toWords(Buffer.from(description, "utf8"))),
    ...tag(6, intWords(expiry, 4)),
    ...new Array(104).fill(0),
  ];
  return bech32.encode(prefix + amount, words, false);
}

function setup(t, { network = "testnet", mintUrl = "https://testnut.cashu.space", balance = 50_000, policy = { maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 500, minReserveSats: 5_000 } } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "bitcode-cashu-rail-"));
  const old = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(base, "home");
  const root = path.join(base, "project");
  const workDir = path.join(base, "cashu-wallet");
  mkdirSync(root);
  t.after(() => {
    if (old === undefined) delete process.env.BITCODE_HOME;
    else process.env.BITCODE_HOME = old;
    rmSync(base, { recursive: true, force: true });
  });
  setFinancePolicy(policy, { root });
  const calls = { balance: 0, send: [], melt: [], quote: [], quoteState: [], checkPending: 0, info: 0 };
  const sampleToken = `cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vdGVzdG51dC5jYXNodS5zcGFjZSJ9XX0`;
  const walletImpl = {
    balance: async () => { calls.balance++; return `0: ${mintUrl} ${balance} sat`; },
    send: async (amount, locktime) => { calls.send.push({ amount, locktime }); return `Token:\n${sampleToken}`; },
    melt: async (inv, opts) => { calls.melt.push({ invoice: inv, opts }); return { status: "PAID", feePaidSats: 12, preimage: "cd".repeat(32) }; },
    checkPending: async () => { calls.checkPending++; return { status: "confirmed" }; },
  };
  const mintImpl = {
    info: async () => { calls.info++; return { name: "Testnut", nuts: { 3: {}, 4: {}, 5: {} } }; },
    meltQuote: async ({ request, unit }) => {
      calls.quote.push({ request, unit });
      return { quote: "mq_123", amount: 5_000, fee_reserve: 25, state: "UNPAID", expiry: Math.floor(Date.now() / 1000) + 900 };
    },
    meltQuoteState: async id => {
      calls.quoteState.push(id);
      return { quote: id, state: "PAID", fee_paid: 12, payment_preimage: "cd".repeat(32) };
    },
  };
  const config = { cashu: { network, mintUrl, workDir } };
  return { base, home: process.env.BITCODE_HOME, root, workDir, config, calls, sampleToken, walletImpl, mintImpl, rail: createCashuRail({ walletImpl, mintImpl }) };
}

test("Cashu send proposal prepares, executes once, and keeps raw bearer token out of audit, state and publicProposal", async t => {
  const x = setup(t);
  const proposal = await prepareProposal(x.rail, x.config, { action: "send", amountSats: 2_500, locktimeSeconds: 300 }, { root: x.root });
  assert.equal(proposal.rail, "cashu");
  assert.equal(proposal.action, "send");
  assert.equal(proposal.network, "testnet");
  assert.equal(proposal.mintUrl, "https://testnut.cashu.space");
  assert.equal(proposal.amountSats, 2_500);
  assert.equal(proposal.feeSats, 0);
  assert.equal(proposal.locktimeSeconds, 300);
  assert.equal(proposal.balanceSats, 50_000);
  assert.equal(proposal.token, undefined);

  let reviewed;
  const res = await executeProposal({ cashu: x.rail }, x.config, proposal.id, {
    root: x.root,
    approve: p => { reviewed = p; return true; },
  });
  assert.equal(reviewed.token, undefined);
  assert.equal(res.status, "confirmed");
  assert.equal(res.token, x.sampleToken);
  assert.match(res.tokenHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(x.calls.send, [{ amount: 2_500, locktime: 300 }]);

  // Raw bearer token must NEVER appear in audit.jsonl, state.json, or financeStatus()
  const store = openFinanceStore(x.root);
  const auditText = readFileSync(store.auditFile, "utf8");
  const stateText = readFileSync(store.file, "utf8");
  assert.equal(auditText.includes(x.sampleToken), false);
  assert.equal(stateText.includes(x.sampleToken), false);
  assert.equal(auditText.includes(res.tokenHash), true);
  assert.equal(financeStatus({ root: x.root }).proposals[0].token, undefined);
  assert.equal(financeStatus({ root: x.root }).proposals[0].tokenHash, res.tokenHash);
  // And redaction removes the bearer token if it appears anywhere in tool text
  assert.equal(redactSecrets(`emitted ${res.token}`), "emitted [redacted cashu token]");

  // Cannot re-execute
  await assert.rejects(executeProposal({ cashu: x.rail }, x.config, proposal.id, { root: x.root, approve: () => true }), /confirmed/);
});

test("Cashu melt proposal binds BOLT11 invoice, quote fee_reserve, conflicts, failure release and reconciliation", async t => {
  const x = setup(t);
  const inv = invoice();
  const proposal = await prepareProposal(x.rail, x.config, { action: "melt", invoice: `lightning:${inv}` }, { root: x.root });
  assert.equal(proposal.rail, "cashu");
  assert.equal(proposal.action, "melt");
  assert.equal(proposal.amountSats, 5_000);
  assert.equal(proposal.feeLimitSats, 25);
  assert.equal(proposal.meltQuoteId, "mq_123");
  assert.equal(proposal.paymentHash, "ab".repeat(32));

  // Duplicate melt proposal for the same invoice is rejected
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "melt", invoice: inv }, { root: x.root }), /already has an open or paid Cashu melt proposal/);

  // Executing once confirms and checks fee <= feeLimitSats
  const result = await executeProposal({ cashu: x.rail }, x.config, proposal.id, { root: x.root, approve: () => true });
  assert.deepEqual(result, { status: "confirmed", id: proposal.id, rail: "cashu", feePaidSats: 12, preimage: "cd".repeat(32) });

  // Failed melt releases the reservation so another invoice can reuse the same hash
  const inv2 = invoice({ hash: "ef".repeat(32) });
  const failingRail = createCashuRail({
    walletImpl: { ...x.walletImpl, melt: async () => ({ status: "FAILED", failure_reason: "NO_ROUTE" }) },
    mintImpl: x.mintImpl,
  });
  const p2 = await prepareProposal(failingRail, x.config, { action: "melt", invoice: inv2 }, { root: x.root });
  const failed = await executeProposal({ cashu: failingRail }, x.config, p2.id, { root: x.root, approve: () => true });
  assert.deepEqual(failed, { status: "failed", id: p2.id, rail: "cashu", failureReason: "NO_ROUTE" });

  // Interrupted melt stays unknown until reconciled via mintImpl.meltQuoteState
  const stuckRail = createCashuRail({
    walletImpl: { ...x.walletImpl, melt: async () => { throw new Error("mint timeout"); } },
    mintImpl: x.mintImpl,
  });
  const p3 = await prepareProposal(stuckRail, x.config, { action: "melt", invoice: inv2 }, { root: x.root });
  await assert.rejects(executeProposal({ cashu: stuckRail }, x.config, p3.id, { root: x.root, approve: () => true }), /outcome unknown for mq_123/);
  assert.equal(financeStatus({ root: x.root }).proposals.find(p => p.id === p3.id).status, "unknown");
  const rec = await reconcileProposal({ cashu: x.rail }, x.config, p3.id, { root: x.root });
  assert.deepEqual(rec, { id: p3.id, rail: "cashu", reference: "mq_123", status: "confirmed", feePaidSats: 12, preimage: "cd".repeat(32) });

  // Fee above approved maximum fails and leaves status unknown
  const inv3 = invoice({ hash: "11".repeat(32) });
  const greedyRail = createCashuRail({
    walletImpl: { ...x.walletImpl, melt: async () => "Paid\nFee paid: 40 sat" },
    mintImpl: x.mintImpl,
  });
  const p4 = await prepareProposal(greedyRail, x.config, { action: "melt", invoice: inv3 }, { root: x.root });
  await assert.rejects(executeProposal({ cashu: greedyRail }, x.config, p4.id, { root: x.root, approve: () => true }), /above the approved maximum/);
  assert.equal(financeStatus({ root: x.root }).proposals.find(p => p.id === p4.id).status, "unknown");
});

test("Cashu mainnet, invalid intents, live balance drop and recovery checks fail closed before network calls", async t => {
  const x = setup(t);

  // Mainnet BOLT11 invoice must fail inside intent() before any network call
  const callsBefore = { ...x.calls };
  await assert.rejects(
    prepareProposal(x.rail, x.config, { action: "melt", invoice: invoice({ prefix: "lnbc" }) }, { root: x.root }),
    /mainnet invoices are refused/,
  );
  assert.equal(x.calls.info, callsBefore.info);
  assert.equal(x.calls.balance, callsBefore.balance);
  assert.equal(x.calls.quote.length, 0);

  // Mainnet mint network & mainnet mint URL rejected
  await assert.rejects(
    prepareProposal(x.rail, { cashu: { network: "mainnet" } }, { action: "send", amountSats: 100 }, { root: x.root }),
    /test networks/,
  );
  await assert.rejects(
    prepareProposal(x.rail, { cashu: { network: "testnet", mintUrl: "https://mint.minibits.cash/Bitcoin" } }, { action: "send", amountSats: 100 }, { root: x.root }),
    /test networks/,
  );
  const mainnetInfoRail = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, info: async () => ({ network: "mainnet" }) } });
  await assert.rejects(prepareProposal(mainnetInfoRail, x.config, { action: "send", amountSats: 100 }, { root: x.root }), /test networks/);

  // Network mismatch & invalid inputs
  await assert.rejects(
    prepareProposal(x.rail, { cashu: { network: "regtest", workDir: x.workDir } }, { action: "melt", invoice: invoice({ prefix: "lntb" }) }, { root: x.root }),
    /mint is on regtest/,
  );
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "melt", invoice: invoice({ amount: "" }) }, { root: x.root }), /positive whole amount/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "send", amountSats: 100, locktimeSeconds: -5 }, { root: x.root }), /locktimeSeconds/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "melt", invoice: invoice(), maxFeeSats: 10 }, { root: x.root }), /exceeds maxFeeSats/);

  // Live balance drop below minReserveSats prevents execution
  let curBalance = 50_000;
  const dropRail = createCashuRail({
    walletImpl: { ...x.walletImpl, balance: async () => curBalance },
    mintImpl: x.mintImpl,
  });
  const p = await prepareProposal(dropRail, x.config, { action: "send", amountSats: 10_000 }, { root: x.root });
  curBalance = 12_000; // 12,000 - 10,000 < minReserveSats (5,000)
  await assert.rejects(executeProposal({ cashu: dropRail }, x.config, p.id, { root: x.root, approve: () => true }), /minimum reserve/);
  assert.equal(x.calls.send.length, 0);

  // Interrupted send recovery & reconciliation
  const crashedRail = createCashuRail({
    walletImpl: {
      ...x.walletImpl,
      send: async () => { throw new Error("cdk crash"); },
      checkPending: async () => ({ status: "failed", failureReason: "proofs_unspent" }),
    },
    mintImpl: x.mintImpl,
  });
  await assert.rejects(executeProposal({ cashu: crashedRail }, x.config, p.id, { root: x.root, approve: () => true }), /outcome unknown/);
  const recSend = await reconcileProposal({ cashu: crashedRail }, x.config, p.id, { root: x.root });
  assert.equal(recSend.status, "failed");

  // Recovery before sendStartedAt vs after sendStartedAt
  const pBefore = await prepareProposal(x.rail, x.config, { action: "send", amountSats: 500 }, { root: x.root });
  openFinanceStore(x.root).update(s => { s.proposals.find(i => i.id === pBefore.id).status = "executing"; });
  assert.equal(recoverProposal({ cashu: x.rail }, pBefore.id, { root: x.root }).status, "rejected");

  const pAfter = await prepareProposal(x.rail, x.config, { action: "send", amountSats: 501 }, { root: x.root });
  openFinanceStore(x.root).update(s => { const item = s.proposals.find(i => i.id === pAfter.id); item.status = "executing"; item.sendStartedAt = new Date().toISOString(); });
  assert.equal(recoverProposal({ cashu: x.rail }, pAfter.id, { root: x.root }).status, "unknown");

  // Failure before record() releases reservation
  const preFailRail = createCashuRail({
    walletImpl: x.walletImpl,
    mintImpl: x.mintImpl,
  });
  const pPre = await prepareProposal(preFailRail, x.config, { action: "send", amountSats: 600 }, { root: x.root });
  await assert.rejects(executeProposal({ cashu: { ...preFailRail, execute: async () => { throw notExecuted(new Error("precheck fail")); } } }, x.config, pPre.id, { root: x.root, approve: () => true }), /precheck fail/);
  assert.equal(financeStatus({ root: x.root }).proposals.find(i => i.id === pPre.id).status, "rejected");

  // Validation, NUT flags, quote mismatch, live mismatch & fallback fee paths
  await assert.rejects(prepareProposal(x.rail, { cashu: { network: "testnet", mintUrl: "not-a-url" } }, { action: "send", amountSats: 10 }, { root: x.root }), /invalid Cashu mintUrl/);
  await assert.rejects(prepareProposal(x.rail, { cashu: { network: "testnet", mintUrl: "https://user:pass@mint.example" } }, { action: "send", amountSats: 10 }, { root: x.root }), /without credentials/);
  await assert.rejects(prepareProposal(x.rail, { cashu: { network: "testnet", unit: "usd" } }, { action: "send", amountSats: 10 }, { root: x.root }), /only supports unit/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "bad" }, { root: x.root }), /must be "send" or "melt"/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "send", amountSats: 10, invoice: invoice() }, { root: x.root }), /does not take an invoice/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "send", amountSats: 0 }, { root: x.root }), /positive safe integer/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "melt", invoice: "" }, { root: x.root }), /BOLT11 invoice required/);
  await assert.rejects(prepareProposal(x.rail, x.config, { action: "melt", invoice: invoice({}), maxFeeSats: -1 }, { root: x.root }), /nonnegative safe integer/);

  const noSwap = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, info: async () => ({ nuts: { 3: { disabled: true } } }) } });
  await assert.rejects(prepareProposal(noSwap, x.config, { action: "send", amountSats: 100 }, { root: x.root }), /disabled ecash/);
  const noMelt = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, info: async () => ({ nuts: { 5: { disabled: true } } }) } });
  await assert.rejects(prepareProposal(noMelt, x.config, { action: "melt", invoice: invoice({ hash: "21".repeat(32) }) }, { root: x.root }), /disabled Lightning/);

  const badQuote = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, meltQuote: async () => ({ amount: 999, fee_reserve: 5 }) } });
  await assert.rejects(prepareProposal(badQuote, x.config, { action: "melt", invoice: invoice({ hash: "22".repeat(32) }) }, { root: x.root }), /does not match invoice/);
  const badReserve = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, meltQuote: async () => ({ amount: 5000, fee_reserve: -3 }) } });
  await assert.rejects(prepareProposal(badReserve, x.config, { action: "melt", invoice: invoice({ hash: "23".repeat(32) }) }, { root: x.root }), /invalid fee reserve/);

  // Quote expiry shorter than invoice expiry; fallback fee limit without mintImpl; execute/reconcile branches
  const shortExpiry = Math.floor(Date.now() / 1000) + 120;
  const shortQuoteRail = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, meltQuote: async () => ({ quote: "qs", amount: 5000, fee_reserve: 15, expiry: shortExpiry }) } });
  const pShort = await prepareProposal(shortQuoteRail, x.config, { action: "melt", invoice: invoice({ hash: "24".repeat(32) }) }, { root: x.root });
  assert.equal(pShort.expiresAt, new Date(shortExpiry * 1000).toISOString());

  const walletOnlyRail = createCashuRail({ walletImpl: { ...x.walletImpl, melt: async () => "Paid\nFee paid: 5 sat\nPreimage: " + "ee".repeat(32) } });
  const pFallback = await prepareProposal(walletOnlyRail, x.config, { action: "melt", invoice: invoice({ hash: "25".repeat(32) }) }, { root: x.root });
  assert.equal(pFallback.feeLimitSats, 50);
  const resTextMelt = await executeProposal({ cashu: walletOnlyRail }, x.config, pFallback.id, { root: x.root, approve: () => true });
  assert.deepEqual(resTextMelt, { status: "confirmed", id: pFallback.id, rail: "cashu", feePaidSats: 5, preimage: "ee".repeat(32) });

  // Live rejects mintUrl / workDir change
  await assert.rejects(executeProposal({ cashu: x.rail }, { cashu: { network: "testnet", mintUrl: "https://other.mint", workDir: x.workDir } }, pShort.id, { root: x.root, approve: () => true }), /different Cashu mint/);
  await assert.rejects(executeProposal({ cashu: x.rail }, { cashu: { network: "testnet", mintUrl: x.config.cashu.mintUrl, workDir: path.join(x.base, "other-wallet") } }, pShort.id, { root: x.root, approve: () => true }), /different Cashu wallet/);

  // Send error & reconcile branches (no token, fee too high, confirmed/submitted/unknown)
  const noTokRail = createCashuRail({ walletImpl: { ...x.walletImpl, send: async () => "no token here" }, mintImpl: x.mintImpl });
  const pNoTok = await prepareProposal(noTokRail, x.config, { action: "send", amountSats: 200 }, { root: x.root });
  await assert.rejects(executeProposal({ cashu: noTokRail }, x.config, pNoTok.id, { root: x.root, approve: () => true }), /outcome unknown/);
  assert.equal((await reconcileProposal({ cashu: x.rail }, x.config, pNoTok.id, { root: x.root })).status, "confirmed");

  const submitCheckRail = createCashuRail({ walletImpl: { ...x.walletImpl, checkPending: async () => ({ status: "pending" }) }, mintImpl: x.mintImpl });
  const pSub = await prepareProposal(submitCheckRail, x.config, { action: "send", amountSats: 201 }, { root: x.root });
  openFinanceStore(x.root).update(s => { const item = s.proposals.find(i => i.id === pSub.id); item.status = "unknown"; item.sendStartedAt = new Date().toISOString(); });
  assert.equal((await reconcileProposal({ cashu: submitCheckRail }, x.config, pSub.id, { root: x.root })).status, "submitted");

  // Pending melt & melt reconciliation branches (PENDING -> submitted, UNPAID -> failed, string failure)
  const pendingMeltRail = createCashuRail({
    walletImpl: { ...x.walletImpl, melt: async () => "PENDING" },
    mintImpl: { ...x.mintImpl, meltQuoteState: async () => ({ state: "PENDING" }) },
  });
  const pPend = await prepareProposal(pendingMeltRail, x.config, { action: "melt", invoice: invoice({ hash: "26".repeat(32) }) }, { root: x.root });
  await assert.rejects(executeProposal({ cashu: pendingMeltRail }, x.config, pPend.id, { root: x.root, approve: () => true }), /outcome unknown/);
  assert.equal((await reconcileProposal({ cashu: pendingMeltRail }, x.config, pPend.id, { root: x.root })).status, "submitted");
  const unpaidMeltRail = createCashuRail({ walletImpl: x.walletImpl, mintImpl: { ...x.mintImpl, meltQuoteState: async () => ({ state: "UNPAID" }) } });
  assert.equal((await reconcileProposal({ cashu: unpaidMeltRail }, x.config, pPend.id, { root: x.root })).status, "failed");

  const strFailRail = createCashuRail({ walletImpl: { ...x.walletImpl, melt: async () => "Payment failed: no route" }, mintImpl: x.mintImpl });
  const pStrFail = await prepareProposal(strFailRail, x.config, { action: "melt", invoice: invoice({ hash: "27".repeat(32) }) }, { root: x.root });
  assert.equal((await executeProposal({ cashu: strFailRail }, x.config, pStrFail.id, { root: x.root, approve: () => true })).status, "failed");
});

test("default HTTP cashuMintApi communicates with /v1/info and /v1/melt/quote/bolt11", async t => {
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/v1/info") return res.end(JSON.stringify({ name: "HTTP Mint", nuts: { 3: {}, 5: {} } }));
    if (req.method === "POST" && req.url === "/v1/melt/quote/bolt11") return res.end(JSON.stringify({ quote: "q_http", amount: 5000, fee_reserve: 20, expiry: Math.floor(Date.now() / 1000) + 600 }));
    if (req.method === "GET" && req.url === "/v1/melt/quote/bolt11/q_http") return res.end(JSON.stringify({ quote: "q_http", state: "PAID", fee_paid: 4, payment_preimage: "ff".repeat(32) }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = mkdtempSync(path.join(tmpdir(), "bitcode-cashu-http-"));
  const old = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(base, "home");
  const root = path.join(base, "project");
  const bin = path.join(base, "fake-cdk");
  mkdirSync(root);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(bin, `#!${process.execPath}\nconst a=process.argv.slice(2);\nif(a.includes("balance"))console.log("0: http://127.0.0.1:${port} 50000 sat");\nelse if(a.includes("melt"))console.log("PENDING");\n`, { mode: 0o700 });
  t.after(() => { if (old === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = old; rmSync(base, { recursive: true, force: true }); });
  setFinancePolicy({ maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 500, minReserveSats: 5_000 }, { root });

  const cfg = { cashu: { network: "regtest", mintUrl: `http://127.0.0.1:${port}`, workDir: path.join(base, "w"), cliPath: bin } };
  const rail = createCashuRail();
  const p = await prepareProposal(rail, cfg, { action: "melt", invoice: invoice({ prefix: "lnbcrt", hash: "99".repeat(32) }) }, { root });
  assert.equal(p.meltQuoteId, "q_http");
  assert.equal(p.feeLimitSats, 20);
  await assert.rejects(executeProposal({ cashu: rail }, cfg, p.id, { root, approve: () => true }), /outcome unknown for q_http/);
  const rec = await reconcileProposal({ cashu: rail }, cfg, p.id, { root });
  assert.deepEqual(rec, { id: p.id, rail: "cashu", reference: "q_http", status: "confirmed", feePaidSats: 4, preimage: "ff".repeat(32) });
});

test("parseCashuBalanceSats handles cdk-cli multi-mint text, structured objects and errors", () => {
  assert.equal(parseCashuBalanceSats("0: https://testnut.cashu.space 1,500 sat", "https://testnut.cashu.space"), 1500);
  assert.equal(parseCashuBalanceSats("0: https://other.mint 9000 sat\n1: http://127.0.0.1:3338 250 sat", "http://127.0.0.1:3338"), 250);
  assert.equal(parseCashuBalanceSats("0: https://other.mint 9000 sat", "https://testnut.cashu.space"), 0);
  assert.equal(parseCashuBalanceSats("No funds", "https://testnut.cashu.space"), 0);
  assert.equal(parseCashuBalanceSats({ balanceSats: 420 }, "https://testnut.cashu.space"), 420);
  assert.equal(parseCashuBalanceSats(777, "https://testnut.cashu.space"), 777);
  assert.throws(() => parseCashuBalanceSats("weird output", "https://testnut.cashu.space"), /could not parse/);
});

test("cashu_send, cashu_melt, financeAgentTools and review formatting only prepare proposals", async t => {
  const x = setup(t);
  const tools = cashuTools(x.config, { root: x.root, walletImpl: x.walletImpl, mintImpl: x.mintImpl });
  const sendOut = await tools.find(tool => tool.name === "cashu_send").run({ amount: 1_000, locktime_seconds: 60 });
  const meltOut = await tools.find(tool => tool.name === "cashu_melt").run({ invoice: invoice() });
  assert.match(sendOut, /Payment proposal prepared \(prepared\)/);
  assert.match(sendOut, /bitcode finance execute/);
  assert.match(meltOut, /Payment proposal prepared \(prepared\)/);
  assert.match(meltOut, /bitcode finance execute/);
  assert.equal(x.calls.send.length, 0);
  assert.equal(x.calls.melt.length, 0);

  // financeAgentTools exposes Cashu proposal tools when config.cashu is present
  const finTools = financeAgentTools(x.config, x.root, createRails({ cashuWalletImpl: x.walletImpl, mintImpl: x.mintImpl }));
  assert.deepEqual(finTools.map(tool => tool.name), ["finance_status", "finance_prepare", "finance_prepare_cashu_send", "finance_prepare_cashu_melt"]);
  const preparedSend = await finTools.find(tool => tool.name === "finance_prepare_cashu_send").run({ amount_sats: 400 });
  assert.equal(preparedSend.action, "send");
  assert.equal(preparedSend.status, "prepared");
  const preparedMelt = await finTools.find(tool => tool.name === "finance_prepare_cashu_melt").run({ invoice: invoice({ hash: "88".repeat(32) }) });
  assert.equal(preparedMelt.action, "melt");
  assert.equal(preparedMelt.status, "prepared");

  // review fields and CLI review card render send, melt, bitcoin & lightning cleanly
  const props = financeStatus({ root: x.root }).proposals;
  const sendProp = props.find(p => p.action === "send");
  const meltProp = props.find(p => p.action === "melt");
  assert.ok(proposalFields(sendProp).some(([k, v]) => k === "Locktime" && v === "60s"));
  assert.match(proposalText(meltProp), /Fee limit: up to 25 sats/);
  assert.ok(proposalFields({ rail: "bitcoin", network: "signet", wallet: "w", to: "tb1x", amountSats: 100, feeSats: 10, feeRate: 1, policyVersion: 1, expiresAt: "2026-01-01", id: "id1" }).some(([k]) => k === "Fee"));
  assert.ok(proposalFields({ rail: "lightning", network: "signet", wallet: "02", to: "03", amountSats: 100, feeLimitSats: 10, paymentHash: "aa", description: "memo", policyVersion: 1, expiresAt: "2026-01-01", id: "id2" }).some(([k]) => k === "Description"));
  const full = { level: "full", color: true };
  assert.match(reviewCard(sendProp, full, "en"), /Nothing is emitted until you confirm/);
  assert.match(reviewCard(meltProp, full, "it"), /Niente viene pagato finché non confermi/);
});

const child = (home, ...args) => run(process.execPath, [raceFixture, ...args], { env: { ...process.env, BITCODE_HOME: home } }).then(r => JSON.parse(r.stdout));

test("two processes cannot consume the same Cashu proposal (send or melt)", async t => {
  const x = setup(t);
  const sendRail = createCashuRail({
    walletImpl: { balance: async () => 100_000, send: async () => "cashuA" + "x".repeat(32) },
    mintImpl: { info: async () => ({ nuts: { 3: {}, 4: {}, 5: {} } }) },
  });
  const config = { cashu: { network: "testnet", mintUrl: "https://mint.race.test", workDir: "/tmp/cashu-race" } };
  const pSend = await prepareProposal(sendRail, config, { action: "send", amountSats: 5_000 }, { root: x.root });
  const sendExecFile = path.join(x.base, "send-execs");
  const sendResults = await Promise.all([
    child(x.home, "execute", x.root, pSend.id, sendExecFile),
    child(x.home, "execute", x.root, pSend.id, sendExecFile),
  ]);
  assert.equal(sendResults.filter(r => r.ok).length, 1, JSON.stringify(sendResults));
  assert.match(sendResults.find(r => !r.ok).error, /proposal is (executing|confirmed)/);
  assert.equal(readFileSync(sendExecFile, "utf8").trim().split("\n").length, 1);

  const meltInv = invoice({ hash: "77".repeat(32) });
  const meltRail = createCashuRail({
    walletImpl: { balance: async () => 100_000, melt: async () => ({ status: "PAID", feePaidSats: 2 }) },
    mintImpl: {
      info: async () => ({ nuts: { 5: {} } }),
      meltQuote: async () => ({ quote: "q_race", amount: 5_000, fee_reserve: 50, expiry: Math.floor(Date.now() / 1000) + 600 }),
    },
  });
  const pMelt = await prepareProposal(meltRail, config, { action: "melt", invoice: meltInv }, { root: x.root });
  const meltExecFile = path.join(x.base, "melt-execs");
  const meltResults = await Promise.all([
    child(x.home, "execute", x.root, pMelt.id, meltExecFile),
    child(x.home, "execute", x.root, pMelt.id, meltExecFile),
  ]);
  assert.equal(meltResults.filter(r => r.ok).length, 1, JSON.stringify(meltResults));
  assert.match(meltResults.find(r => !r.ok).error, /proposal is (executing|confirmed)/);
  assert.equal(readFileSync(meltExecFile, "utf8").trim().split("\n").length, 1);
});

test("two processes cannot breach daily budget or min reserve together on Cashu", async t => {
  const x = setup(t);
  const results = await Promise.all([
    child(x.home, "prepare-send", x.root, "20000"),
    child(x.home, "prepare-send", x.root, "20000"),
  ]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  assert.match(results.find(r => !r.ok).error, /daily limit/);
  assert.equal(financeStatus({ root: x.root }).proposals.length, 1);

  // Reserve race: policy dailyLimit allows both, but balance 25,000 - minReserve 5,000 = 20,000 max spendable
  const x2 = setup(t, { policy: { maxPaymentSats: 20_000, dailyLimitSats: 50_000, maxFeeSats: 500, minReserveSats: 5_000 } });
  const invA = invoice({ amount: "50u", hash: "33".repeat(32) });
  const invB = invoice({ amount: "50u", hash: "44".repeat(32) });
  const reserveResults = await Promise.all([
    child(x2.home, "prepare-send", x2.root, "16000", "25000"),
    child(x2.home, "prepare-melt", x2.root, invA, "25000"),
    child(x2.home, "prepare-melt", x2.root, invB, "25000"),
  ]);
  const okCount = reserveResults.filter(r => r.ok).length;
  assert.ok(okCount >= 1 && okCount <= 2, JSON.stringify(reserveResults));
  // Total reserved across accepted proposals must never breach minReserve (25,000 - 5,000 = 20,000)
  const totalReserved = financeStatus({ root: x2.root }).proposals.reduce((s, p) => s + p.amountSats + (p.feeLimitSats ?? p.feeSats), 0);
  assert.ok(totalReserved <= 20_000, `reserved ${totalReserved} exceeded 20000`);
  assert.ok(reserveResults.some(r => !r.ok && /minimum reserve/.test(r.error)), JSON.stringify(reserveResults));
});
