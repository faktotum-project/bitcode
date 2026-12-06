// RGB nodes report balances in raw base units next to the asset's precision.
// Small models convert them wrongly (100000000 at precision 6 became "100.000
// USDT" instead of 100), so bitcode adds exact display values itself.

const BALANCE_KEYS = ["settled", "future", "spendable", "offchain_outbound", "offchain_inbound"];
const MAX_SAFE_UNITS = BigInt(Number.MAX_SAFE_INTEGER);
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;
const PLAIN_INTEGER = /^\d+$/;

function assertPrecision(precision) {
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > 18) {
    throw new Error("precision must be an integer between 0 and 18");
  }
}

/**
 * Exact integer base-unit conversion from human display units (or `{ rawUnits }`)
 * using pure BigInt arithmetic with zero floating-point scaling.
 *
 * By default rejects results exceeding `Number.MAX_SAFE_INTEGER` (pass
 * `{ maxUnits: null }` when an explicit BigInt above `MAX_SAFE_INTEGER` is needed).
 *
 * @param {string | number | bigint | { rawUnits: string | number | bigint }} amount
 * @param {number} precision
 * @param {{ maxUnits?: bigint | null }} [options]
 * @returns {bigint}
 */
export function parseUnits(amount, precision, { maxUnits = MAX_SAFE_UNITS } = {}) {
  assertPrecision(precision);
  if (maxUnits !== null && (typeof maxUnits !== "bigint" || maxUnits <= 0n)) {
    throw new Error("maxUnits must be a positive BigInt or null");
  }
  let units;
  if (amount && typeof amount === "object" && !Array.isArray(amount) && "rawUnits" in amount) {
    const raw = amount.rawUnits;
    if (typeof raw === "bigint") {
      units = raw;
    } else if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw <= 0) throw new Error("rawUnits must be a positive safe integer");
      units = BigInt(raw);
    } else if (typeof raw === "string") {
      const text = raw.trim();
      if (!text) throw new Error("rawUnits is required");
      if (/[eE]/.test(text)) throw new Error("scientific notation is not allowed for rawUnits");
      if (!PLAIN_INTEGER.test(text)) throw new Error("rawUnits must be a positive integer");
      units = BigInt(text);
    } else {
      throw new Error("rawUnits must be a positive integer");
    }
  } else {
    let text;
    if (typeof amount === "bigint") {
      if (amount <= 0n) throw new Error("amount must be greater than zero");
      text = amount.toString();
    } else if (typeof amount === "number") {
      if (!Number.isFinite(amount)) throw new Error("amount must be a finite positive number");
      if (amount <= 0) throw new Error("amount must be greater than zero");
      text = String(amount);
    } else if (typeof amount === "string") {
      text = amount.trim();
      if (!text) throw new Error("amount is required");
    } else {
      throw new Error("amount must be a positive decimal string or number");
    }
    if (/[eE]/.test(text)) throw new Error("scientific notation is not allowed; pass a plain decimal amount");
    if (!PLAIN_DECIMAL.test(text)) throw new Error("amount must be a positive plain decimal number");
    const [whole, frac = ""] = text.split(".");
    if (frac.length > precision) {
      throw new Error(`amount "${text}" has ${frac.length} decimal places, exceeding asset precision ${precision}`);
    }
    const scale = 10n ** BigInt(precision);
    units = BigInt(whole) * scale + BigInt((frac + "0".repeat(precision - frac.length)) || "0");
  }
  if (units <= 0n) throw new Error("amount must be greater than zero");
  if (maxUnits !== null && units > maxUnits) {
    throw new Error(`amount in base units (${units}) exceeds safe integer limit`);
  }
  return units;
}

// Exact integer division by 10^precision, without floating point.
export function formatUnits(raw, precision) {
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > 18) return null;
  let digits;
  try { digits = BigInt(raw); } catch { return null; }
  const negative = digits < 0n;
  const text = (negative ? -digits : digits).toString().padStart(precision + 1, "0");
  const whole = text.slice(0, text.length - precision), fraction = text.slice(text.length - precision).replace(/0+$/, "");
  return (negative ? "-" : "") + whole + (fraction ? "." + fraction : "");
}

function display(balance, precision, ticker) {
  const out = {};
  for (const key of BALANCE_KEYS) {
    if (!(key in balance)) continue;
    const value = formatUnits(balance[key], precision);
    if (value != null) out[key] = ticker ? `${value} ${ticker}` : value;
  }
  return out;
}

// rgb:~/~/~/<recipient>?expiry=...&endpoints=a,b — the recipient is a blinded
// UTXO (utxob) or a witness output (wvout) on some network prefix.
const INVOICE = /rgb:([^\s?/]*?)\/[^\s?]*?\/((?:[a-z0-9]+):(?:utxob|wvout):[A-Za-z0-9_~-]+)(?:\?([^\s]*))?/;

export function parseRgbInvoice(text) {
  const match = typeof text === "string" && text.match(INVOICE);
  if (!match) return null;
  const endpoints = new URLSearchParams(match[3] || "").get("endpoints");
  return { recipient_id: match[2], transport_endpoints: endpoints ? endpoints.split(",").filter(Boolean) : [] };
}

export function parseRgbInvoiceDetails(text) {
  const match = typeof text === "string" && text.match(INVOICE);
  if (!match) return null;
  const params = new URLSearchParams(match[3] || "");
  const endpoints = params.get("endpoints");
  const rawExpiry = params.get("expiry");
  let expiresAt = null;
  if (rawExpiry !== null) {
    if (!/^\d+$/.test(rawExpiry) || Number(rawExpiry) <= 0) throw new Error("RGB invoice has an invalid expiry timestamp");
    expiresAt = new Date(Number(rawExpiry) * 1000).toISOString();
  }
  const [prefix, kind] = match[2].split(":");
  const contractPart = match[1] && match[1] !== "~" ? `rgb:${match[1].replace(/^rgb:/, "")}` : null;
  return {
    recipient_id: match[2],
    transport_endpoints: endpoints ? endpoints.split(",").filter(Boolean) : [],
    prefix,
    kind,
    contract_id: contractPart,
    expires_at: expiresAt,
  };
}

// Small models copy the wrong field out of an invoice (an endpoint ended up as
// recipient_id). For sends, take recipient and endpoints from the invoice text
// itself, wherever the model put it, and refuse assets the node never listed.
export function prepareRgbSend(args, knownAssets) {
  const invoice = Object.values(args || {}).map(parseRgbInvoice).find(Boolean)
    || (/^[a-z0-9]+:(utxob|wvout):[A-Za-z0-9_~-]+$/.test(args?.recipient_id || "") ? { recipient_id: args.recipient_id, transport_endpoints: args.transport_endpoints || [] } : null);
  if (!invoice) throw new Error("pass the receiver's full RGB invoice (rgb:...) as recipient_id");
  if (invoice.recipient_id.includes(":wvout:")) throw new Error("witness (wvout) invoices are not supported by this node tool; ask the receiver for a blinded (utxob) invoice");
  if (knownAssets && !knownAssets.has(args.asset_id)) throw new Error(`asset ${args.asset_id} is not held by this node; list assets first and use its full asset ID`);
  const meta = knownAssets instanceof Map ? knownAssets.get(args.asset_id) : null;
  if (args?.amount !== undefined) {
    if (meta && Number.isSafeInteger(meta.precision)) parseUnits(args.amount, meta.precision);
    else parseUnits(args.amount, 18, { maxUnits: null });
  }
  const { invoice: _, ...rest } = args;
  return { ...rest, recipient_id: invoice.recipient_id, ...(invoice.transport_endpoints.length ? { transport_endpoints: invoice.transport_endpoints } : {}) };
}

// Remembers precision per asset so a later balance lookup by ID or ticker,
// which the node returns without metadata, can still be converted.
export function createRgbFormatter() {
  const assets = new Map();
  const learn = node => {
    if (Array.isArray(node)) return node.forEach(learn);
    if (!node || typeof node !== "object") return;
    if (typeof node.asset_id === "string" && Number.isSafeInteger(node.precision)) {
      const meta = { precision: node.precision, ticker: node.ticker || null };
      assets.set(node.asset_id, meta);
      if (meta.ticker) assets.set(meta.ticker, meta);
    }
    Object.values(node).forEach(learn);
  };
  const annotate = (node, args) => {
    if (Array.isArray(node)) return node.map(item => annotate(item, args));
    if (!node || typeof node !== "object") return node;
    const copy = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, annotate(v, args)]));
    const meta = Number.isSafeInteger(node.precision) ? { precision: node.precision, ticker: node.ticker || null } : null;
    if (meta && node.balance && typeof node.balance === "object") copy.balance_display = display(node.balance, meta.precision, meta.ticker);
    // A bare balance object (asset balance lookup) takes its metadata from the request.
    const lookup = !meta && !node.asset_id && args?.asset_id && assets.get(args.asset_id);
    if (lookup && BALANCE_KEYS.some(key => key in node)) copy.balance_display = display(node, lookup.precision, lookup.ticker);
    return copy;
  };
  function format(result, args) {
    if (typeof result !== "string" || result.startsWith("ERROR:")) return result;
    let data;
    try { data = JSON.parse(result); } catch { return result; }
    learn(data);
    return JSON.stringify(annotate(data, args), null, 2);
  }
  format.knownAssetIds = () => new Set([...assets.keys()].filter(key => key.startsWith("rgb:")));
  format.assetsMap = () => new Map([...assets.entries()].filter(([key]) => key.startsWith("rgb:")));
  format.asset = id => assets.get(id) || null;
  return format;
}

// One deterministic line for the approval prompt, built from the arguments that
// will actually reach the node, never from model-written prose.
export function describeRgbSend(args, asset, network = "signet") {
  const short = id => id.length > 24 ? `${id.slice(0, 16)}…${id.slice(-6)}` : id;
  const unit = asset?.ticker || "units";
  return `Send ${args.amount} ${unit} (${short(args.asset_id || "?")}) to ${short(args.recipient_id || "?")} on ${network}`
    + (args.transport_endpoints?.length ? ` via ${args.transport_endpoints.join(", ")}` : "");
}
