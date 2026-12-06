// @ts-check
import { wallet } from "../../bitcoin/wallet.mjs";
import { esplora } from "../../bitcoin/esplora.mjs";
import { resolveNetwork } from "../../bitcoin/network.mjs";
import { notExecuted, activeProposals } from "../engine.mjs";
import { railOf } from "../store.mjs";

const TEST_NETWORKS = new Set(["signet", "testnet", "testnet4"]);
const OUTPOINT = /^[a-f0-9]{64}:[0-9]+$/;
const isLoopbackHttp = url => url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password;

export function bitcoinNetworkContext(config) {
  const ctx = resolveNetwork(config);
  if (!TEST_NETWORKS.has(ctx.name)) throw new Error("financial execution is limited to Bitcoin test networks");
  if (!config.bitcoin?.esploraUrl || !isLoopbackHttp(new URL(ctx.esploraUrl)))
    throw new Error("finance requires an explicitly configured local HTTP Esplora endpoint");
  return ctx;
}

/** @param {{ walletImpl?: any, apiImpl?: any }} [impls] @returns {import("../engine.mjs").RailAdapter} */
export function createBitcoinRail({ walletImpl, apiImpl } = {}) {
  return {
    rail: "bitcoin",
    context(config) {
      const net = bitcoinNetworkContext(config);
      return { network: net.name, api: apiImpl || esplora(net.esploraUrl), wallet: walletImpl || wallet(net) };
    },
    intent({ to, amountSats, feeRate }) {
      if (typeof to !== "string" || !to.trim()) throw new Error("recipient address required");
      return { to: to.trim(), amountSats: Number(amountSats), feeRate: feeRate == null ? null : Number(feeRate) };
    },
    async prepare(ctx, intent) {
      const rate = intent.feeRate == null ? Number((await ctx.api.feesRecommended()).halfHourFee) : intent.feeRate;
      if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) throw new Error("invalid fee rate");
      const built = await ctx.wallet.createPsbt({ to: intent.to, amountSats: intent.amountSats, feeRate: rate });
      if (!Array.isArray(built.outpoints) || !built.outpoints.length || built.outpoints.some(x => typeof x !== "string" || !OUTPOINT.test(x)))
        throw new Error("wallet did not identify the unsigned transaction inputs");
      const balance = await ctx.wallet.balance({ gap: 20 });
      return {
        wallet: ctx.wallet.file, to: built.to, amountSats: built.amountSats, feeSats: built.feeSats, feeRate: built.feeRate,
        balanceSats: balance.sats, outpoints: built.outpoints, psbt: built.psbt,
      };
    },
    conflicts(proposal, proposals) {
      const reserved = new Set(activeProposals(proposals).filter(p => railOf(p) === "bitcoin").flatMap(p => p.outpoints || []));
      return proposal.outpoints.some(outpoint => reserved.has(outpoint)) ? "transaction inputs are already reserved by another proposal" : null;
    },
    async live(ctx, p) {
      if (p.wallet !== ctx.wallet.file) throw new Error("proposal changed, expired or policy changed");
      const balance = await ctx.wallet.balance({ gap: 20 });
      const available = new Set((await ctx.wallet.listUtxos({ gap: 20 })).map(u => `${u.txid}:${u.vout}`));
      if (p.outpoints.some(outpoint => !available.has(outpoint))) throw new Error("proposal input was spent or is no longer available");
      return { balanceSats: balance.sats };
    },
    reference: p => p.txid || null,
    async execute(ctx, p, record) {
      let signed;
      try { signed = await ctx.wallet.signPsbt({ psbt: p.psbt, broadcast: false }); }
      catch (err) { throw notExecuted(err); }
      record({ txid: signed.txid }, "signed");
      const broadcastTxid = String(await ctx.api.broadcast(signed.hex)).trim();
      if (broadcastTxid !== signed.txid) throw new Error("broadcast returned a different txid");
      return { status: "submitted", txid: signed.txid };
    },
    async reconcile(ctx, p) {
      const tx = await ctx.api.tx(p.txid);
      const paysRecipient = Array.isArray(tx.vout) && tx.vout.some(output => output.scriptpubkey_address === p.to && output.value === p.amountSats);
      if (tx.txid !== p.txid || !paysRecipient || !Number.isSafeInteger(tx.fee) || tx.fee > p.feeSats)
        throw new Error("chain transaction does not match the approved proposal");
      return { status: tx.status?.confirmed ? "confirmed" : "submitted" };
    },
  };
}
