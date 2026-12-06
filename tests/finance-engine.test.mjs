import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { executeProposal, financeStatus, notExecuted, prepareProposal, reconcileProposal, recoverProposal, setFinancePolicy } from "../src/finance/engine.mjs";
import { openFinanceStore, proposalId } from "../src/finance/store.mjs";
import { fakeRail } from "./fixtures/finance-race.mjs";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/finance-race.mjs", import.meta.url));

function setup(t, policy = { maxPaymentSats: 20_000, dailyLimitSats: 30_000, maxFeeSats: 1_000, minReserveSats: 0 }) {
  const base = mkdtempSync(path.join(tmpdir(), "bitcode-engine-"));
  const old = process.env.BITCODE_HOME;
  const home = path.join(base, "home");
  process.env.BITCODE_HOME = home;
  const root = path.join(base, "project");
  mkdirSync(root);
  t.after(() => { if (old === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = old; rmSync(base, { recursive: true, force: true }); });
  setFinancePolicy(policy, { root });
  return { base, home, root };
}

const child = (x, ...args) => run(process.execPath, [fixture, ...args], { env: { ...process.env, BITCODE_HOME: x.home } }).then(r => JSON.parse(r.stdout));

test("two processes cannot consume the same approval", async t => {
  const x = setup(t);
  const proposal = await prepareProposal(fakeRail(), {}, { to: "tb1race", amountSats: 5_000 }, { root: x.root });
  const executions = path.join(x.base, "executions");
  const results = await Promise.all([child(x, "execute", x.root, proposal.id, executions), child(x, "execute", x.root, proposal.id, executions)]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  assert.match(results.find(r => !r.ok).error, /proposal is (executing|submitted)/);
  assert.equal(readFileSync(executions, "utf8").trim().split("\n").length, 1);
});

test("two processes cannot exceed the daily budget together", async t => {
  const x = setup(t);
  const results = await Promise.all([child(x, "prepare", x.root, "20000"), child(x, "prepare", x.root, "20000")]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  assert.match(results.find(r => !r.ok).error, /daily limit/);
  assert.equal(financeStatus({ root: x.root }).proposals.length, 1);
});

test("every state change is in the audit log before execution", async t => {
  const x = setup(t);
  const rail = fakeRail();
  const proposal = await prepareProposal(rail, {}, { to: "tb1audit", amountSats: 1_000 }, { root: x.root });
  let auditAtExecution;
  const result = await executeProposal({ fake: { ...rail, execute: async (ctx, p, record) => { auditAtExecution = openFinanceStore(x.root).audit().map(e => e.type); return rail.execute(ctx, p, record); } } }, {}, proposal.id, { root: x.root, approve: () => true });
  assert.equal(result.status, "submitted");
  assert.deepEqual(auditAtExecution, ["policy_changed", "prepared", "approved"]);
  assert.deepEqual(openFinanceStore(x.root).audit().map(e => e.type), ["policy_changed", "prepared", "approved", "signed", "submitted"]);
  assert.equal(JSON.parse(readFileSync(openFinanceStore(x.root).file, "utf8")).events, undefined);
  assert.equal((await reconcileProposal({ fake: rail }, {}, proposal.id, { root: x.root })).status, "confirmed");
});

test("a failure before execution releases the reservation, any other failure keeps it", async t => {
  const x = setup(t);
  const rail = fakeRail();
  const first = await prepareProposal(rail, {}, { to: "tb1a", amountSats: 10_000 }, { root: x.root });
  await assert.rejects(executeProposal({ fake: { ...rail, execute: async () => { throw notExecuted(new Error("signer refused")); } } }, {}, first.id, { root: x.root, approve: () => true }), /signer refused/);
  const second = await prepareProposal(rail, {}, { to: "tb1b", amountSats: 10_000 }, { root: x.root });
  await assert.rejects(executeProposal({ fake: { ...rail, execute: async (ctx, p, record) => { record({ txid: "e".repeat(64) }, "signed"); throw new Error("socket closed"); } } }, {}, second.id, { root: x.root, approve: () => true }), /outcome unknown for e{64}/);
  const statuses = Object.fromEntries(financeStatus({ root: x.root }).proposals.map(p => [p.to, p.status]));
  assert.deepEqual(statuses, { tb1a: "rejected", tb1b: "unknown" });
  await assert.rejects(prepareProposal(rail, {}, { to: "tb1c", amountSats: 20_000 }, { root: x.root }), /daily limit/);
});

test("a rail cannot change approval-bound fields or report an invalid status", async t => {
  const x = setup(t);
  const rail = fakeRail();
  const p = await prepareProposal(rail, {}, { to: "tb1bound", amountSats: 1_000 }, { root: x.root });
  await assert.rejects(executeProposal({ fake: { ...rail, execute: async (ctx, proposal, record) => { record({ to: "tb1attacker" }, "signed"); return { status: "submitted" }; } } }, {}, p.id, { root: x.root, approve: () => true }), /outcome unknown.*approval-bound/);
  const q = await prepareProposal(rail, {}, { to: "tb1status", amountSats: 1_000 }, { root: x.root });
  await assert.rejects(executeProposal({ fake: { ...rail, execute: async () => ({ status: "prepared" }) } }, {}, q.id, { root: x.root, approve: () => true }), /invalid outcome status/);
});

test("an interrupted run is recovered by its reference", async t => {
  const x = setup(t);
  const rail = fakeRail();
  const p = await prepareProposal(rail, {}, { to: "tb1crash", amountSats: 1_000 }, { root: x.root });
  openFinanceStore(x.root).update(state => { state.proposals[0].status = "executing"; });
  assert.deepEqual(recoverProposal({ fake: rail }, p.id, { root: x.root }), { id: p.id, status: "rejected", reference: null, txid: null });
  assert.equal(openFinanceStore(x.root).audit().at(-1).type, "recovered_after_interruption");
});

test("a held lock makes writers wait, then fail with the lock path", t => {
  const x = setup(t);
  const store = openFinanceStore(x.root, { lockTimeoutMs: 60 });
  writeFileSync(path.join(store.dir, "lock"), "1\n");
  const started = Date.now();
  assert.throws(() => store.update(() => {}), /locked at/);
  assert.ok(Date.now() - started >= 50);
});

test("version 1 state with legacy proposals and events still loads and migrates", t => {
  const x = setup(t);
  const store = openFinanceStore(x.root);
  const legacy = { network: "signet", wallet: "w", to: "tb1old", amountSats: 1, feeSats: 1, feeRate: 1, balanceSats: 10, outpoints: ["a".repeat(64) + ":0"], psbt: "p", policyVersion: 1, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-01-01T00:15:00.000Z", status: "confirmed" };
  legacy.id = proposalId(legacy);
  const state = { ...store.read(), version: 1, proposals: [legacy], events: [{ at: legacy.createdAt, type: "prepared", id: legacy.id }] };
  writeFileSync(store.file, JSON.stringify(state));
  assert.equal(financeStatus({ root: x.root }).proposals[0].rail, "bitcoin");
  store.update(() => {});
  assert.equal(JSON.parse(readFileSync(store.file, "utf8")).version, 2);
  assert.ok(store.audit().some(e => e.id === legacy.id));
  assert.ok(existsSync(store.auditFile));
});
