// @ts-check
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, fsyncSync } from "node:fs";
import path from "node:path";
import { bitcodeHome } from "../paths.mjs";

const STATES = new Set(["prepared", "executing", "submitted", "confirmed", "unknown", "rejected", "failed"]);
export const ACTIVE_STATES = Object.freeze(new Set(["prepared", "executing", "submitted", "unknown"]));
const RELEASED_STATES = new Set(["rejected", "failed"]);
const STATE_VERSION = 2;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 25;
// Execution outcome fields change after preparation; every other field is
// bound to the approval through the proposal id.
export const OUTCOME_FIELDS = Object.freeze(new Set(["txid", "sendStartedAt", "feePaidSats", "preimage", "failureReason", "token", "tokenHash"]));
const UNHASHED_FIELDS = new Set(["id", "status", ...OUTCOME_FIELDS]);

const integer = (value, label) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label} must be a nonnegative safe integer in sats`);
  return n;
};

export function validatePolicy(input) {
  const policy = {
    maxPaymentSats: integer(input.maxPaymentSats, "maxPaymentSats"),
    dailyLimitSats: integer(input.dailyLimitSats, "dailyLimitSats"),
    maxFeeSats: integer(input.maxFeeSats, "maxFeeSats"),
    minReserveSats: integer(input.minReserveSats, "minReserveSats"),
  };
  if (!policy.maxPaymentSats || !policy.dailyLimitSats || !policy.maxFeeSats) throw new Error("payment, daily and fee limits must be positive");
  return policy;
}

export function financeDir(root = process.cwd()) {
  const dir = path.resolve(bitcodeHome(), "finance");
  const project = path.resolve(root);
  if (dir === project || dir.startsWith(project + path.sep)) throw new Error("BITCODE_HOME finance state must be outside the project workspace");
  return dir;
}

function atomicJson(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const dirFd = openSync(path.dirname(file), "r");
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}

function appendDurable(file, lines) {
  const fd = openSync(file, "a", 0o600);
  try {
    appendFileSync(fd, lines.map(line => JSON.stringify(line) + "\n").join(""));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function acquireLock(lock, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return openSync(lock, "wx", 0o600); }
    catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new Error(`financial state is locked at ${lock}; inspect the owner before recovery`);
      pause(LOCK_RETRY_MS);
    }
  }
}

/** @param {string} [root] @param {{ lockTimeoutMs?: number }} [options] */
export function openFinanceStore(root = process.cwd(), { lockTimeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const dir = financeDir(root);
  const checkBoundary = () => {
    const realDir = realpathSync(dir);
    const realRoot = realpathSync(root);
    if (realDir === realRoot || realDir.startsWith(realRoot + path.sep)) throw new Error("finance state resolves inside the project workspace");
  };
  const file = path.join(dir, "state.json");
  const auditFile = path.join(dir, "audit.jsonl");
  const lock = path.join(dir, "lock");
  const empty = () => ({ version: STATE_VERSION, policy: null, policyVersion: 0, proposals: [] });
  const read = () => {
    if (!existsSync(dir)) return empty();
    checkBoundary();
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : empty();
    if (![1, STATE_VERSION].includes(data.version) || !Array.isArray(data.proposals)) throw new Error("invalid financial state; execution denied");
    if (data.policy != null) validatePolicy(data.policy);
    if (!Number.isSafeInteger(data.policyVersion) || data.policyVersion < 0) throw new Error("invalid financial policy version; execution denied");
    if (data.proposals.some(p => !STATES.has(p.status))) throw new Error("invalid financial proposal state; execution denied");
    if (data.proposals.some(p => proposalId(p) !== p.id)) throw new Error("financial proposal integrity check failed; execution denied");
    return data;
  };
  /** @template T @param {(state: any, audit: (type: string, id: string | null, detail?: object) => void) => T} fn @returns {T} */
  const update = fn => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkBoundary();
    chmodSync(dir, 0o700);
    const fd = acquireLock(lock, lockTimeoutMs);
    try {
      writeFileSync(fd, `${process.pid}\n`);
      fsyncSync(fd);
      const state = read();
      const events = [];
      const result = fn(state, (type, id, detail = {}) => events.push({ at: new Date().toISOString(), type, id, ...detail }));
      if (state.events?.length) events.unshift(...state.events);
      delete state.events;
      state.version = STATE_VERSION;
      if (events.length) appendDurable(auditFile, events);
      atomicJson(file, state);
      return result;
    } finally { closeSync(fd); rmSync(lock, { force: true }); }
  };
  const audit = () => existsSync(auditFile)
    ? readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
    : [];
  return { dir, file, auditFile, read, update, audit };
}

export function recoverFinanceLock(root = process.cwd()) {
  const dir = financeDir(root);
  const lock = path.join(dir, "lock");
  if (!existsSync(lock)) return false;
  const pid = Number(readFileSync(lock, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("lock owner is invalid; inspect manually");
  try { process.kill(pid, 0); throw new Error(`financial process ${pid} is still running`); }
  catch (err) { if (err.code !== "ESRCH") throw err; }
  rmSync(lock);
  return true;
}

const canonical = value => Array.isArray(value)
  ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
    : JSON.stringify(value ?? null);

function legacyBitcoinProposalId(proposal) {
  const fields = { network: proposal.network, wallet: proposal.wallet, to: proposal.to, amountSats: proposal.amountSats, feeSats: proposal.feeSats, feeRate: proposal.feeRate, balanceSats: proposal.balanceSats, outpoints: proposal.outpoints, psbt: proposal.psbt, policyVersion: proposal.policyVersion, createdAt: proposal.createdAt, expiresAt: proposal.expiresAt };
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function proposalId(proposal) {
  if (!proposal.rail) return legacyBitcoinProposalId(proposal);
  const bound = Object.fromEntries(Object.entries(proposal).filter(([key]) => !UNHASHED_FIELDS.has(key)));
  return createHash("sha256").update(canonical(bound)).digest("hex");
}

export const railOf = proposal => proposal.rail || "bitcoin";
export const reservedSats = proposal => BigInt(proposal.amountSats ?? 0) + BigInt(proposal.feeLimitSats ?? proposal.feeSats ?? 0);

export function checkPolicy(policy, proposal, state, now = new Date()) {
  validatePolicy(policy);
  if ((proposal.amountSats ?? 0) > policy.maxPaymentSats) throw new Error("payment exceeds per-payment limit");
  if ((proposal.feeLimitSats ?? proposal.feeSats ?? 0) > policy.maxFeeSats) throw new Error("fee exceeds maximum");
  const satsNeeded = reservedSats(proposal);
  if (satsNeeded > 0n) {
    const day = now.toISOString().slice(0, 10);
    const spent = state.proposals.filter(p => !RELEASED_STATES.has(p.status) && (p.createdAt?.startsWith(day) || ACTIVE_STATES.has(p.status)))
      .reduce((sum, p) => sum + reservedSats(p), 0n);
    if (spent + satsNeeded > BigInt(policy.dailyLimitSats)) throw new Error("daily limit or existing reservations exceeded");
    const reserved = state.proposals.filter(p => ACTIVE_STATES.has(p.status) && railOf(p) === railOf(proposal))
      .reduce((sum, p) => sum + reservedSats(p), 0n);
    if (BigInt(proposal.balanceSats) - reserved - satsNeeded < BigInt(policy.minReserveSats)) throw new Error("minimum reserve would be breached");
  }
}

export function assertProposal(state, id, expected = "prepared") {
  if (!/^[a-f0-9]{64}$/.test(id || "")) throw new Error("invalid proposal id");
  const p = state.proposals.find(x => x.id === id);
  if (!p) throw new Error("proposal not found");
  if (!STATES.has(p.status)) throw new Error("invalid proposal status");
  if (p.status !== expected) throw new Error(`proposal is ${p.status}, expected ${expected}`);
  if (proposalId(p) !== p.id) throw new Error("proposal integrity check failed");
  return p;
}
