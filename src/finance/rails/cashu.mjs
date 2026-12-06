// @ts-check
import { createHash } from "node:crypto";
import { cashuWallet } from "../../cashu/wallet.mjs";
import { resolveCashuNetwork } from "../../cashu/network.mjs";
import { decodeBolt11 } from "../../lightning/bolt11.mjs";
import { httpGet, httpPostJson } from "../../http.mjs";
import { notExecuted } from "../engine.mjs";
import { railOf } from "../store.mjs";

const TEST_NETWORKS = new Set(["testnet", "regtest", "signet", "testnet4", "simnet"]);
const MAINNET_MINT_HOSTS = new Set(["mint.minibits.cash", "8333.space", "mint.coinos.io", "mint.lnvoltz.com", "mint.macadamia.cash", "stablenut.cashu.space"]);
const ALLOWED_INVOICE_NETS = {
  testnet: new Set(["testnet", "signet"]),
  regtest: new Set(["regtest"]),
  signet: new Set(["signet"]),
};
const SETTLED_ELSEWHERE = new Set(["rejected", "failed"]);
const MIN_DEFAULT_FEE_LIMIT_SATS = 10;

const sha256 = value => createHash("sha256").update(value).digest("hex");

function defaultFeeLimitSats(amountSats, policy) {
  return Math.min(policy.maxFeeSats, Math.max(MIN_DEFAULT_FEE_LIMIT_SATS, Math.ceil(amountSats / 100)));
}

function cashuMintApi(mintUrl) {
  const base = mintUrl.replace(/\/$/, "");
  return {
    info: () => httpGet(`${base}/v1/info`),
    meltQuote: ({ request, unit = "sat" }) => httpPostJson(`${base}/v1/melt/quote/bolt11`, { request, unit }),
    meltQuoteState: quoteId => httpGet(`${base}/v1/melt/quote/bolt11/${encodeURIComponent(quoteId)}`),
  };
}

function parseMintUrl(mintUrl) {
  let u;
  try { u = new URL(mintUrl); } catch { throw new Error("invalid Cashu mintUrl"); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new Error("Cashu mintUrl must be a plain HTTP(S) URL without credentials");
  if (MAINNET_MINT_HOSTS.has(u.hostname.toLowerCase())) throw new Error("financial execution is limited to Cashu mints on test networks");
  return u;
}

function extractToken(raw) {
  if (!raw) return null;
  const text = typeof raw === "object" ? raw.token : raw;
  const m = typeof text === "string" ? text.match(/\b(cashu[AB][A-Za-z0-9_-]{8,}={0,2})\b/) : null;
  return m ? m[1] : null;
}

export function parseCashuBalanceSats(raw, mintUrl) {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) throw new Error("invalid Cashu balance");
    return raw;
  }
  if (raw && typeof raw === "object") {
    const n = Number(raw.balanceSats ?? raw.sats);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid Cashu balance");
    return n;
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text || /no\s+(?:funds|balance|mints|proofs)/i.test(text)) return 0;
    if (/^\d+$/.test(text)) return Number(text);
    const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
    const target = mintUrl.replace(/\/$/, "").toLowerCase();
    if (lines.some(l => /https?:\/\/\S+/i.test(l))) {
      const line = lines.find(l => l.match(/https?:\/\/\S+/i)?.[0]?.replace(/\/$/, "").toLowerCase() === target);
      if (!line) return 0;
      const m = line.replace(/^\d+:\s*/, "").replace(/https?:\/\/\S+/i, "").match(/(\d[\d,]*)\s*(?:sats?)?\b/i);
      if (m) return Number(m[1].replace(/,/g, ""));
    } else {
      const m = text.match(/(\d[\d,]*)\s*sats?\b/i);
      if (m) return Number(m[1].replace(/,/g, ""));
    }
  }
  throw new Error("could not parse Cashu balance");
}

function checkedFee(limit, rawFee) {
  if (rawFee == null) return undefined;
  const fee = Number(rawFee);
  if (!Number.isSafeInteger(fee) || fee < 0 || fee > limit) {
    throw new Error("mint reported a fee above the approved maximum");
  }
  return fee;
}

function parseMeltOutcome(p, raw) {
  if (raw && typeof raw === "object") {
    const status = String(raw.status ?? raw.state ?? "").toUpperCase();
    if (["FAILED", "UNPAID", "EXPIRED"].includes(status)) {
      return { status: "failed", failureReason: String(raw.failureReason || raw.failure_reason || status) };
    }
    if (["PAID", "SUCCEEDED", "CONFIRMED"].includes(status)) {
      const feePaidSats = checkedFee(p.feeLimitSats, raw.feePaidSats ?? raw.fee_paid);
      const preimage = raw.preimage || raw.payment_preimage;
      return { status: "confirmed", ...(feePaidSats != null ? { feePaidSats } : {}), ...(preimage ? { preimage: String(preimage) } : {}) };
    }
    if (status === "PENDING") return null;
    throw new Error(`cashu melt is ${status || "in an unknown state"}`);
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (/\b(?:unpaid|failed|error|expired)\b/i.test(text) && !/\bpaid\b/i.test(text)) {
      return { status: "failed", failureReason: text.slice(0, 200) };
    }
    if (/\bpending\b/i.test(text)) return null;
    if (/\bpaid\b|melt\s+successful|\bsucceeded\b/i.test(text)) {
      const feeMatch = text.match(/fee(?:\s+paid)?\s*[:=]\s*(\d+)\s*sat/i);
      const preimageMatch = text.match(/preimage\s*[:=]\s*([0-9a-f]{64})/i);
      const feePaidSats = checkedFee(p.feeLimitSats, feeMatch?.[1]);
      return { status: "confirmed", ...(feePaidSats != null ? { feePaidSats } : {}), ...(preimageMatch ? { preimage: preimageMatch[1] } : {}) };
    }
  }
  throw new Error("cashu melt returned unrecognized output");
}

async function readBalanceSats(ctx) {
  return parseCashuBalanceSats(await ctx.wallet.balance(), ctx.mintUrl);
}

/** @param {{ walletImpl?: any, mintImpl?: any }} [impls] @returns {import("../engine.mjs").RailAdapter} */
export function createCashuRail({ walletImpl, mintImpl } = {}) {
  return {
    rail: "cashu",
    context(config) {
      const net = resolveCashuNetwork(config);
      if (!TEST_NETWORKS.has(net.name)) throw new Error("financial execution is limited to Cashu mints on test networks");
      if (net.unit !== "sat") throw new Error('Cashu financial execution only supports unit "sat"');
      parseMintUrl(net.mintUrl);
      const wallet = walletImpl || cashuWallet(net);
      const mint = mintImpl || (walletImpl ? null : cashuMintApi(net.mintUrl));
      return { network: net.name, mintUrl: net.mintUrl, workDir: net.workDir, unit: net.unit, wallet, mint };
    },
    intent(input = {}) {
      const action = input.action || (input.invoice != null ? "melt" : "send");
      if (action !== "send" && action !== "melt") throw new Error('Cashu action must be "send" or "melt"');
      if (action === "send") {
        if (input.invoice != null) throw new Error("Cashu send does not take an invoice");
        const amountSats = Number(input.amountSats ?? input.amount);
        if (!Number.isSafeInteger(amountSats) || amountSats <= 0) throw new Error("amountSats must be a positive safe integer");
        const rawLock = input.locktimeSeconds ?? input.locktime_seconds;
        let locktimeSeconds = null;
        if (rawLock != null && rawLock !== "") {
          locktimeSeconds = Number(rawLock);
          if (!Number.isSafeInteger(locktimeSeconds) || locktimeSeconds <= 0) throw new Error("locktimeSeconds must be a positive integer");
        }
        return { action: "send", amountSats, locktimeSeconds };
      }
      if (typeof input.invoice !== "string" || !input.invoice.trim()) throw new Error("BOLT11 invoice required");
      const cleanInvoice = input.invoice.trim().replace(/^lightning:/i, "").toLowerCase();
      const decoded = decodeBolt11(cleanInvoice);
      if (decoded.network === "mainnet") throw new Error("financial execution is limited to test networks; mainnet invoices are refused");
      if (decoded.amountMsat == null || decoded.amountMsat <= 0 || decoded.amountMsat % 1000 !== 0) {
        throw new Error("the invoice must state a positive whole amount in sats");
      }
      if (!decoded.paymentHash) throw new Error("the invoice has no payment hash");
      const feeLimitSats = input.maxFeeSats == null || input.maxFeeSats === "" ? null : Number(input.maxFeeSats);
      if (feeLimitSats != null && (!Number.isSafeInteger(feeLimitSats) || feeLimitSats < 0)) {
        throw new Error("maxFeeSats must be a nonnegative safe integer");
      }
      return {
        action: "melt",
        invoice: cleanInvoice,
        amountSats: decoded.amountMsat / 1000,
        paymentHash: decoded.paymentHash,
        invoiceNetwork: decoded.network,
        destination: decoded.payeeNodeKey || null,
        description: decoded.description || "",
        expiresAt: new Date((decoded.timestamp + decoded.expirySeconds) * 1000).toISOString(),
        feeLimitSats,
      };
    },
    async prepare(ctx, intent, policy) {
      if (intent.action === "melt" && !ALLOWED_INVOICE_NETS[ctx.network]?.has(intent.invoiceNetwork)) {
        throw new Error(`invoice is for ${intent.invoiceNetwork}, the Cashu mint is on ${ctx.network}`);
      }
      if (typeof ctx.mint?.info === "function") {
        const info = await ctx.mint.info();
        if (info?.network && !TEST_NETWORKS.has(info.network)) throw new Error("financial execution is limited to Cashu mints on test networks");
        if (intent.action === "melt" && info?.nuts?.["5"]?.disabled) throw new Error("mint has disabled Lightning melting");
        if (intent.action === "send" && info?.nuts?.["3"]?.disabled) throw new Error("mint has disabled ecash token swaps");
      }
      const balanceSats = await readBalanceSats(ctx);
      if (intent.action === "send") {
        return {
          action: "send",
          mintUrl: ctx.mintUrl,
          wallet: ctx.workDir,
          amountSats: intent.amountSats,
          feeSats: 0,
          ...(intent.locktimeSeconds != null ? { locktimeSeconds: intent.locktimeSeconds } : {}),
          balanceSats,
        };
      }
      let feeLimitSats;
      let meltQuoteId = null;
      let expiresAt = intent.expiresAt;
      if (typeof ctx.mint?.meltQuote === "function") {
        const quote = await ctx.mint.meltQuote({ request: intent.invoice, unit: ctx.unit });
        if (!quote || typeof quote !== "object") throw new Error("mint returned an invalid melt quote");
        if (quote.amount != null && Number(quote.amount) !== intent.amountSats) throw new Error("mint melt quote amount does not match invoice");
        const reserve = Number(quote.fee_reserve ?? 0);
        if (!Number.isSafeInteger(reserve) || reserve < 0) throw new Error("mint returned an invalid fee reserve");
        if (intent.feeLimitSats != null && reserve > intent.feeLimitSats) {
          throw new Error(`mint fee reserve (${reserve} sats) exceeds maxFeeSats (${intent.feeLimitSats})`);
        }
        feeLimitSats = intent.feeLimitSats ?? reserve;
        if (quote.quote != null) meltQuoteId = String(quote.quote);
        if (quote.expiry != null) {
          const expiryMs = Number(quote.expiry) * 1000;
          if (Number.isFinite(expiryMs) && expiryMs < new Date(expiresAt).getTime()) expiresAt = new Date(expiryMs).toISOString();
        }
      } else {
        feeLimitSats = intent.feeLimitSats ?? defaultFeeLimitSats(intent.amountSats, policy);
      }
      return {
        action: "melt",
        mintUrl: ctx.mintUrl,
        wallet: ctx.workDir,
        ...(intent.destination ? { to: intent.destination } : {}),
        amountSats: intent.amountSats,
        feeLimitSats,
        paymentHash: intent.paymentHash,
        ...(intent.description ? { description: intent.description } : {}),
        ...(meltQuoteId ? { meltQuoteId } : {}),
        balanceSats,
        invoice: intent.invoice,
        expiresAt,
      };
    },
    conflicts(proposal, proposals) {
      if (proposal.action !== "melt") return null;
      const taken = proposals.some(
        p => railOf(p) === "cashu" && p.action === "melt" && p.paymentHash === proposal.paymentHash && !SETTLED_ELSEWHERE.has(p.status),
      );
      return taken ? "this invoice already has an open or paid Cashu melt proposal" : null;
    },
    async live(ctx, p) {
      if (p.mintUrl !== ctx.mintUrl) throw new Error("proposal was prepared for a different Cashu mint");
      if (p.wallet !== ctx.workDir) throw new Error("proposal was prepared for a different Cashu wallet");
      return { balanceSats: await readBalanceSats(ctx) };
    },
    reference(p) {
      if (!p.sendStartedAt) return null;
      return p.action === "melt" ? (p.meltQuoteId || p.paymentHash) : (p.tokenHash || p.id);
    },
    async execute(ctx, p, record) {
      try { record({ sendStartedAt: new Date().toISOString() }, "sending"); }
      catch (err) { throw notExecuted(err); }
      if (p.action === "send") {
        const raw = await ctx.wallet.send(p.amountSats, p.locktimeSeconds);
        const token = extractToken(raw);
        if (!token) throw new Error("wallet did not return an ecash token");
        const feePaidSats = checkedFee(p.feeSats, typeof raw === "object" ? raw.feePaidSats : undefined) ?? 0;
        return { status: "confirmed", feePaidSats, token, tokenHash: sha256(token) };
      }
      const raw = await ctx.wallet.melt(p.invoice, { maxFeeSats: p.feeLimitSats, quoteId: p.meltQuoteId });
      const outcome = parseMeltOutcome(p, raw);
      if (!outcome) throw new Error("cashu melt is in an unknown pending state");
      return outcome;
    },
    async reconcile(ctx, p) {
      if (p.action === "melt") {
        if (typeof ctx.mint?.meltQuoteState === "function") {
          const q = await ctx.mint.meltQuoteState(p.meltQuoteId || p.paymentHash);
          return parseMeltOutcome(p, q) || { status: "submitted" };
        }
        if (typeof ctx.wallet?.checkPending === "function") {
          return parseMeltOutcome(p, await ctx.wallet.checkPending(p)) || { status: "submitted" };
        }
        throw new Error("cannot reconcile Cashu melt without meltQuoteState or checkPending");
      }
      if (typeof ctx.wallet?.checkPending !== "function") throw new Error("cannot reconcile Cashu send without wallet checkPending");
      const res = await ctx.wallet.checkPending(p);
      const st = String(res?.status || "").toLowerCase();
      if (st === "confirmed" || st === "spent") {
        const token = extractToken(res.token);
        const tokenHash = token ? sha256(token) : res.tokenHash;
        return { status: "confirmed", ...(token ? { token } : {}), ...(tokenHash ? { tokenHash } : {}) };
      }
      if (st === "failed" || st === "unspent") return { status: "failed", failureReason: String(res.failureReason || "not_sent") };
      if (st === "submitted" || st === "pending") return { status: "submitted" };
      throw new Error("Cashu send outcome could not be verified automatically; inspect wallet proofs");
    },
  };
}
