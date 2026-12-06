// @ts-check
import { lnd } from "../../lightning/lnd.mjs";
import { resolveLightning } from "../../lightning/network.mjs";
import { decodeBolt11 } from "../../lightning/bolt11.mjs";
import { notExecuted } from "../engine.mjs";
import { railOf } from "../store.mjs";

const TEST_NETWORKS = new Set(["testnet", "testnet4", "signet", "regtest", "simnet"]);
const INVOICE_NETWORK = { testnet: "testnet", testnet4: "testnet", signet: "signet", regtest: "regtest", simnet: "regtest" };
const PAY_TIMEOUT_SECONDS = 60;
const MIN_DEFAULT_FEE_LIMIT_SATS = 10;
const SETTLED_ELSEWHERE = new Set(["rejected", "failed"]);

const feeSats = payment => payment.fee_sat != null ? Number(payment.fee_sat) : Math.ceil(Number(payment.fee_msat || 0) / 1000);

export function defaultFeeLimitSats(amountSats, policy) {
  return Math.min(policy.maxFeeSats, Math.max(MIN_DEFAULT_FEE_LIMIT_SATS, Math.ceil(amountSats / 100)));
}

function paymentOutcome(p, payment) {
  if (payment.payment_hash && payment.payment_hash !== p.paymentHash) throw new Error("node reported a payment for a different invoice");
  if (payment.status === "SUCCEEDED") {
    const fee = feeSats(payment);
    if (!Number.isSafeInteger(fee) || fee > p.feeLimitSats) throw new Error("node reported a fee above the approved maximum");
    return { status: "confirmed", feePaidSats: fee, preimage: payment.payment_preimage };
  }
  if (payment.status === "FAILED") return { status: "failed", failureReason: String(payment.failure_reason || "FAILED") };
  return null;
}

/** @param {{ lndImpl?: any }} [impls] @returns {import("../engine.mjs").RailAdapter} */
export function createLightningRail({ lndImpl } = {}) {
  return {
    rail: "lightning",
    async context(config) {
      const resolved = lndImpl ? null : resolveLightning(config);
      if (!lndImpl && !resolved) throw new Error("Lightning payments need lightning.lndRestUrl and a macaroon in the config");
      const node = lndImpl || lnd(resolved.lnd);
      const info = await node.getInfo();
      const network = info.chains?.[0]?.network;
      if (!TEST_NETWORKS.has(network)) throw new Error("financial execution is limited to Lightning nodes on test networks");
      return { network, node, identity: info.identity_pubkey };
    },
    intent({ invoice, maxFeeSats }) {
      if (typeof invoice !== "string" || !invoice.trim()) throw new Error("BOLT11 invoice required");
      const decoded = decodeBolt11(invoice);
      if (decoded.amountMsat == null || decoded.amountMsat % 1000 !== 0) throw new Error("the invoice must state a whole amount in sats; ask the payee for one");
      const feeLimitSats = maxFeeSats == null || maxFeeSats === "" ? null : Number(maxFeeSats);
      if (feeLimitSats != null && (!Number.isSafeInteger(feeLimitSats) || feeLimitSats < 0)) throw new Error("maxFeeSats must be a nonnegative safe integer");
      return {
        invoice: invoice.trim().toLowerCase(), amountSats: decoded.amountMsat / 1000, paymentHash: decoded.paymentHash,
        invoiceNetwork: decoded.network, expiresAt: new Date((decoded.timestamp + decoded.expirySeconds) * 1000).toISOString(), feeLimitSats,
      };
    },
    async prepare(ctx, intent, policy) {
      if (INVOICE_NETWORK[ctx.network] !== intent.invoiceNetwork) throw new Error(`invoice is for ${intent.invoiceNetwork}, the node is on ${ctx.network}`);
      const checked = await ctx.node.decodePayReq(intent.invoice);
      if (checked.payment_hash !== intent.paymentHash || Number(checked.num_satoshis) !== intent.amountSats) throw new Error("the node decoded a different invoice");
      if (checked.destination === ctx.identity) throw new Error("the invoice was issued by this node");
      const channels = await ctx.node.channelBalance();
      return {
        wallet: ctx.identity, to: checked.destination, amountSats: intent.amountSats,
        feeLimitSats: intent.feeLimitSats ?? defaultFeeLimitSats(intent.amountSats, policy),
        paymentHash: intent.paymentHash, description: String(checked.description || ""),
        balanceSats: Number(channels.local_balance?.sat ?? channels.balance ?? 0), invoice: intent.invoice, expiresAt: intent.expiresAt,
      };
    },
    conflicts(proposal, proposals) {
      const taken = proposals.some(p => railOf(p) === "lightning" && p.paymentHash === proposal.paymentHash && !SETTLED_ELSEWHERE.has(p.status));
      return taken ? "this invoice already has an open or paid proposal" : null;
    },
    async live(ctx, p) {
      if (p.wallet !== ctx.identity) throw new Error("proposal was prepared for a different Lightning node");
      const channels = await ctx.node.channelBalance();
      return { balanceSats: Number(channels.local_balance?.sat ?? channels.balance ?? 0) };
    },
    reference: p => p.sendStartedAt ? p.paymentHash : null,
    async execute(ctx, p, record) {
      try { record({ sendStartedAt: new Date().toISOString() }, "sending"); }
      catch (err) { throw notExecuted(err); }
      const response = await ctx.node.payInvoice({ paymentRequest: p.invoice, feeLimitSat: p.feeLimitSats, timeoutSeconds: PAY_TIMEOUT_SECONDS });
      const outcome = paymentOutcome(p, response.result || response);
      if (!outcome) throw new Error(`payment is ${(response.result || response).status || "in an unknown state"}`);
      return outcome;
    },
    async reconcile(ctx, p) {
      const { payments = [] } = await ctx.node.listPayments();
      const payment = payments.find(x => x.payment_hash === p.paymentHash);
      if (!payment) throw new Error("the node has no payment for this invoice yet");
      return paymentOutcome(p, payment) || { status: "submitted" };
    },
  };
}
