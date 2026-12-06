// @ts-check
import { ACTIVE_STATES, OUTCOME_FIELDS, assertProposal, checkPolicy, openFinanceStore, proposalId, railOf, validatePolicy } from "./store.mjs";

const PROPOSAL_TTL_MS = 15 * 60_000;
const PRIVATE_FIELDS = new Set(["psbt", "token", "proofs"]);
const withoutPrivate = obj => Object.fromEntries(Object.entries(obj).filter(([key]) => !PRIVATE_FIELDS.has(key)));

/**
 * A rail adapter turns a validated intent into an approval-bound proposal and
 * executes it. Errors thrown by `execute` mean the outcome is unknown unless
 * they are created with `notExecuted`.
 * @typedef {object} RailAdapter
 * @property {string} rail
 * @property {(config: any) => any} context resolves the network and clients; `network` must be set
 * @property {(input: any) => { amountSats: number } & Record<string, any>} intent validates input before any network call
 * @property {(ctx: any, intent: any, policy: any) => Promise<Record<string, any>>} prepare returns bound fields; `expiresAt` may shorten the proposal lifetime
 * @property {(proposal: any, proposals: any[]) => string | null} [conflicts] rejects a proposal that collides with another one
 * @property {(ctx: any, proposal: any) => Promise<{ balanceSats: number }>} live re-reads balances right before execution
 * @property {(proposal: any) => string | null} reference identifier to reconcile by once execution started
 * @property {(ctx: any, proposal: any, record: (patch: object, type: string) => void) => Promise<{ status: string } & Record<string, any>>} execute
 * @property {(ctx: any, proposal: any) => Promise<{ status: string } & Record<string, any>>} reconcile
 */

export class NotExecutedError extends Error {}
export const notExecuted = err => Object.assign(new NotExecutedError(err.message), { cause: err });

export const publicProposal = proposal => withoutPrivate(proposal);

const OUTCOME_STATES = new Set(["submitted", "confirmed", "failed"]);

function outcomeFields(patch) {
  if ("status" in patch && !OUTCOME_STATES.has(patch.status)) throw new Error(`rail returned an invalid outcome status: ${patch.status}`);
  const unknown = Object.keys(patch).filter(key => key !== "status" && !OUTCOME_FIELDS.has(key));
  if (unknown.length) throw new Error(`rail tried to change approval-bound fields: ${unknown.join(", ")}`);
  const { status, ...fields } = patch;
  return fields;
}

function railFor(rails, proposal) {
  const adapter = rails[railOf(proposal)];
  if (!adapter) throw new Error(`no adapter for the ${railOf(proposal)} rail`);
  return adapter;
}

export function setFinancePolicy(input, { root = process.cwd() } = {}) {
  const policy = validatePolicy(input);
  return openFinanceStore(root).update((state, audit) => {
    if (state.proposals.some(p => ["executing", "unknown"].includes(p.status))) throw new Error("reconcile executing or unknown payments before changing policy");
    state.policy = policy;
    state.policyVersion++;
    for (const p of state.proposals) if (p.status === "prepared") p.status = "rejected";
    audit("policy_changed", null, { version: state.policyVersion });
    return { policy, version: state.policyVersion };
  });
}

export function financeStatus({ root = process.cwd() } = {}) {
  const state = openFinanceStore(root).read();
  return { policy: state.policy, policyVersion: state.policyVersion, proposals: state.proposals.map(p => ({ rail: railOf(p), ...publicProposal(p) })) };
}

/**
 * @param {RailAdapter} adapter
 * @param {any} config
 * @param {any} input
 * @param {{ root?: string, now?: Date }} [options]
 */
export async function prepareProposal(adapter, config, input, { root = process.cwd(), now = new Date() } = {}) {
  const ctx = await adapter.context(config);
  const store = openFinanceStore(root);
  const { policy, policyVersion } = store.read();
  if (!policy) throw new Error("set an explicit financial policy first");
  const intent = adapter.intent(input);
  const isAssetRail = adapter.rail === "rgb" && typeof intent.assetId === "string";
  if (!Number.isSafeInteger(intent.amountSats) || (isAssetRail ? intent.amountSats < 0 : intent.amountSats <= 0)) {
    throw new Error(isAssetRail ? "amountSats must be a nonnegative safe integer" : "amountSats must be a positive safe integer");
  }
  if (intent.amountSats > policy.maxPaymentSats) throw new Error("payment exceeds per-payment limit");
  const { expiresAt: railExpiry, ...draft } = await adapter.prepare(ctx, intent, policy);
  const lifetimeEnd = Math.min(now.getTime() + PROPOSAL_TTL_MS, railExpiry ? new Date(railExpiry).getTime() : Infinity);
  if (lifetimeEnd <= now.getTime()) throw new Error("payment request has already expired");
  /** @type {Record<string, any>} */
  const proposal = {
    rail: adapter.rail, network: ctx.network, ...draft, policyVersion,
    createdAt: now.toISOString(), expiresAt: new Date(lifetimeEnd).toISOString(), status: "prepared",
  };
  proposal.id = proposalId(proposal);
  return store.update((current, audit) => {
    if (!current.policy || current.policyVersion !== proposal.policyVersion) throw new Error("policy changed during preparation");
    for (const p of current.proposals) if (p.status === "prepared" && new Date(p.expiresAt) <= now) { p.status = "rejected"; audit("expired", p.id); }
    if (current.proposals.some(p => p.id === proposal.id)) throw new Error("identical proposal already exists");
    const conflict = adapter.conflicts?.(proposal, current.proposals);
    if (conflict) throw new Error(conflict);
    checkPolicy(current.policy, proposal, current, now);
    current.proposals.push(proposal);
    audit("prepared", proposal.id, {
      rail: proposal.rail, network: proposal.network, amountSats: proposal.amountSats,
      ...(proposal.assetId ? { assetId: proposal.assetId, baseUnits: proposal.baseUnits } : {}),
    });
    return publicProposal(proposal);
  });
}

/**
 * Executes a prepared proposal once. `approve` receives the public proposal and
 * must come from trusted human interaction, never from the model.
 * @param {Record<string, RailAdapter>} rails
 * @param {any} config
 * @param {string} id
 * @param {{ approve?: (proposal: any) => unknown, root?: string, now?: Date }} [options]
 */
export async function executeProposal(rails, config, id, { approve, root = process.cwd(), now = new Date() } = {}) {
  if (typeof approve !== "function") throw new Error("trusted human approval callback required");
  const store = openFinanceStore(root);
  const initial = assertProposal(store.read(), id);
  const adapter = railFor(rails, initial);
  const ctx = await adapter.context(config);
  if (initial.network !== ctx.network) throw new Error("proposal network mismatch");
  if (new Date(initial.expiresAt) <= now) throw new Error("proposal expired");
  if (!await approve(publicProposal({ rail: adapter.rail, ...initial }))) return { status: "rejected_by_user", id };
  const live = await adapter.live(ctx, initial);
  const prepared = store.update((state, audit) => {
    const p = assertProposal(state, id);
    if (p.policyVersion !== state.policyVersion || new Date(p.expiresAt) <= now) throw new Error("proposal changed, expired or policy changed");
    checkPolicy(state.policy, { ...p, balanceSats: live.balanceSats }, { ...state, proposals: state.proposals.filter(x => x.id !== id) }, now);
    p.status = "executing";
    audit("approved", id, { rail: adapter.rail, policyVersion: p.policyVersion });
    return { ...p };
  });
  const record = (patch, type) => store.update((state, audit) => {
    const p = assertProposal(state, id, "executing");
    const fields = outcomeFields(patch);
    const safe = withoutPrivate(fields);
    Object.assign(p, safe);
    audit(type, id, safe);
  });
  let outcome;
  try {
    outcome = await adapter.execute(ctx, prepared, record);
  } catch (err) {
    const settled = err instanceof NotExecutedError;
    const reference = store.update((state, audit) => {
      const p = assertProposal(state, id, "executing");
      p.status = settled ? "rejected" : "unknown";
      audit(settled ? "execution_failed" : "outcome_unknown", id, { reason: err.message });
      return adapter.reference(p);
    });
    if (settled) throw err.cause || err;
    throw new Error(`payment outcome unknown${reference ? ` for ${reference}` : ""}; reconcile before any new payment (${err.message})`);
  }
  const fields = outcomeFields(outcome);
  const safe = withoutPrivate(fields);
  store.update((state, audit) => {
    const p = assertProposal(state, id, "executing");
    Object.assign(p, safe);
    p.status = outcome.status;
    audit(outcome.status, id, safe);
  });
  return { status: outcome.status, id, rail: adapter.rail, ...fields };
}

/**
 * @param {Record<string, RailAdapter>} rails
 * @param {any} config
 * @param {string} id
 * @param {{ root?: string }} [options]
 */
export async function reconcileProposal(rails, config, id, { root = process.cwd() } = {}) {
  const store = openFinanceStore(root);
  const p = store.read().proposals.find(x => x.id === id);
  if (!p) throw new Error("proposal not found");
  const adapter = railFor(rails, p);
  if (!["submitted", "unknown", "executing"].includes(p.status) || !adapter.reference(p)) throw new Error("proposal has no transaction to reconcile");
  const ctx = await adapter.context(config);
  if (p.network !== ctx.network) throw new Error("proposal network mismatch");
  const outcome = await adapter.reconcile(ctx, p);
  const fields = outcomeFields(outcome);
  const safe = withoutPrivate(fields);
  return store.update((state, audit) => {
    const current = state.proposals.find(x => x.id === id);
    if (!current || adapter.reference(current) !== adapter.reference(p)) throw new Error("proposal changed during reconciliation");
    Object.assign(current, safe);
    current.status = outcome.status;
    audit("reconciled", id, { status: current.status, ...safe });
    return { id, rail: adapter.rail, reference: adapter.reference(current), status: current.status, ...fields };
  });
}

/**
 * Settles a proposal left in `executing` by a crash: with a reference the
 * payment may have left, so it stays reserved as `unknown`.
 * @param {Record<string, RailAdapter>} rails
 * @param {string} id
 * @param {{ root?: string }} [options]
 */
export function recoverProposal(rails, id, { root = process.cwd() } = {}) {
  return openFinanceStore(root).update((state, audit) => {
    const p = assertProposal(state, id, "executing");
    const reference = railFor(rails, p).reference(p);
    p.status = reference ? "unknown" : "rejected";
    audit("recovered_after_interruption", id, { status: p.status, ...(reference ? { reference } : {}) });
    return { id, status: p.status, reference: reference || null, txid: p.txid || null };
  });
}

export const activeProposals = proposals => proposals.filter(p => ACTIVE_STATES.has(p.status));
