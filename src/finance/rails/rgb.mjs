// @ts-check
import { mcpConnect, mcpResult } from "../../mcp.mjs";
import { formatUnits, parseRgbInvoiceDetails, parseUnits } from "../../rgb/format.mjs";
import { ACTIVE_STATES, railOf } from "../store.mjs";
import { notExecuted } from "../engine.mjs";

const RLN_NETWORKS = {
  Bitcoin: "mainnet",
  Testnet: "testnet",
  Testnet4: "testnet4",
  Signet: "signet",
  SignetCustom: "signet",
  Regtest: "regtest",
  bitcoin: "mainnet",
  mainnet: "mainnet",
  testnet: "testnet",
  testnet4: "testnet4",
  signet: "signet",
  signetcustom: "signet",
  regtest: "regtest",
};
const TEST_NETWORKS = new Set(["testnet", "testnet4", "signet", "regtest"]);
/** @type {Record<string, Set<string>>} */
const INVOICE_PREFIXES = {
  signet: new Set(["sbc"]),
  testnet: new Set(["tb"]),
  testnet4: new Set(["tb", "tb4"]),
  regtest: new Set(["bcrt"]),
};
const SETTLED_ELSEWHERE = new Set(["rejected", "failed"]);
const ASSET_ID_RE = /^rgb:[A-Za-z0-9_~-]+$/;
const RECIPIENT_RE = /^([a-z0-9]+):(utxob|wvout):[A-Za-z0-9_~-]+$/;
const ENDPOINT_RE = /^(?:rpcs?|https?):\/\/[^\s]+$/;

const serverName = config => config?.rgb?.mcpServer || "kaleido";

/** @param {unknown} raw */
export function normalizeRgbNetwork(raw) {
  const key = String(raw || "").trim();
  return RLN_NETWORKS[key] || RLN_NETWORKS[key.toLowerCase()] || "unknown";
}

/** @param {string} nodeUrl @param {typeof fetch} [fetchImpl] */
export async function probeRlnNetwork(nodeUrl, fetchImpl = fetch) {
  /** @type {Response} */
  let res;
  /** @type {any} */
  let body;
  try {
    res = await fetchImpl(new URL("/networkinfo", nodeUrl), { signal: AbortSignal.timeout(10_000) });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    throw new Error(`RGB node at ${nodeUrl} is unreachable: ${err.message}`);
  }
  if (!res.ok) {
    const detail = body?.error || `HTTP ${res.status}`;
    throw new Error(`RGB node at ${nodeUrl} is not ready: ${detail}`);
  }
  return { reported: body?.network, network: normalizeRgbNetwork(body?.network), height: body?.height ?? null };
}

function normalizeAssets(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") return [...(raw.nia || []), ...(raw.uda || []), ...(raw.cfa || [])];
  return [];
}

function normalizeTransfers(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.transfers)) return raw.transfers;
  return [];
}

function parseToolPayload(raw, label) {
  if (typeof raw !== "string") return raw;
  if (raw.startsWith("ERROR:")) throw new Error(raw.slice(6).trim() || `${label} failed`);
  try { return JSON.parse(raw); }
  catch { throw new Error(`RGB MCP tool ${label} returned invalid JSON`); }
}

/** @param {any[]} tools @param {string} suffix */
export function findRgbTool(tools, suffix) {
  const re = new RegExp(`(?:^|_)(?:rln|wdk)_${suffix}$`);
  const fallback = new RegExp(`(?:^|_)${suffix}$`);
  return tools.find(t => re.test(t.name))
    || tools.find(t => fallback.test(t.name) && !(suffix === "send_asset" && /liquid_send_asset$/.test(t.name)))
    || null;
}

/**
 * @param {(suffix: string, args?: any, required?: boolean) => Promise<any>} call
 * @param {{ getNetworkInfo?: (() => Promise<any>) | null, isDisplayUnits?: () => boolean }} [options]
 */
function buildMcpAdapter(call, { getNetworkInfo = null, isDisplayUnits = () => false } = {}) {
  return {
    get sendAssetIsDisplayUnits() { return isDisplayUnits(); },
    getNetworkInfo,
    getNodeInfo: () => call("get_node_info", {}, false),
    listAssets: () => call("list_assets", {}, true).then(normalizeAssets),
    getBalances: () => call("get_balances", { skip_sync: true }, false),
    sendAsset: args => call("send_asset", args, true),
    refreshTransfers: args => call("refresh_transfers", args || { skip_sync: false }, false),
    listTransfers: args => call("list_transfers", args, true).then(normalizeTransfers),
  };
}

const isDisplayAmountTool = tool => /display\s+units/i.test(String(tool?.parameters?.properties?.amount?.description || tool?.inputSchema?.properties?.amount?.description || ""));

/** @param {any[]} tools @param {{ getNetworkInfo?: (() => Promise<any>) | null }} [options] */
function wrapToolList(tools, { getNetworkInfo = null } = {}) {
  const sendTool = findRgbTool(tools, "send_asset");
  return buildMcpAdapter(async (suffix, args = {}, required = true) => {
    const tool = findRgbTool(tools, suffix);
    if (!tool) {
      if (!required) return null;
      throw new Error(`RGB MCP server does not expose ${suffix}`);
    }
    return parseToolPayload(await tool.run(args, {}), tool.name);
  }, {
    getNetworkInfo: getNetworkInfo || (findRgbTool(tools, "get_network_info") ? () => {
      const tool = findRgbTool(tools, "get_network_info");
      return tool.run({}, {}).then(r => parseToolPayload(r, tool.name));
    } : null),
    isDisplayUnits: () => isDisplayAmountTool(sendTool),
  });
}

function wrapMcpClient(getClient, { allowedTools = null, getNetworkInfo = null, defaultDisplayUnits = false } = {}) {
  let toolsMeta = null;
  const ensure = async () => {
    const client = await getClient();
    if (!toolsMeta) {
      const info = typeof client.initialize === "function" ? await client.initialize() : null;
      const listed = (!info || info.capabilities?.tools) && typeof client.listTools === "function" ? await client.listTools() : [];
      toolsMeta = allowedTools ? listed.filter(d => allowedTools.includes(d.name)) : listed;
    }
    return { client, list: toolsMeta };
  };
  return buildMcpAdapter(async (suffix, args = {}, required = true) => {
    const { client, list } = await ensure();
    const def = findRgbTool(list, suffix);
    if (!def && list.length) {
      if (!required) return null;
      throw new Error(`RGB MCP server does not expose ${suffix}`);
    }
    const name = def?.name || `rln_${suffix}`;
    return parseToolPayload(mcpResult(await client.callTool(name, args)), name);
  }, {
    getNetworkInfo,
    isDisplayUnits: () => {
      const def = toolsMeta ? findRgbTool(toolsMeta, "send_asset") : null;
      return def ? isDisplayAmountTool(def) : defaultDisplayUnits;
    },
  });
}

function wrapMcpMethods(impl) {
  if (typeof impl.callTool === "function") {
    return wrapMcpClient(() => impl, { getNetworkInfo: impl.getNetworkInfo || impl.get_network_info || null });
  }
  const map = {
    get_node_info: impl.getNodeInfo || impl.get_node_info,
    list_assets: impl.listAssets || impl.list_assets,
    get_balances: impl.getBalances || impl.get_balances,
    send_asset: impl.sendAsset || impl.send_asset,
    refresh_transfers: impl.refreshTransfers || impl.refresh_transfers,
    list_transfers: impl.listTransfers || impl.list_transfers,
  };
  if (typeof map.list_assets !== "function" || typeof map.send_asset !== "function" || typeof map.list_transfers !== "function") {
    throw new Error("invalid RGB MCP adapter: listAssets, sendAsset and listTransfers are required");
  }
  const netInfoFn = impl.getNetworkInfo || impl.get_network_info || impl.networkInfo;
  return buildMcpAdapter(async (suffix, args = {}) => {
    const fn = map[suffix];
    if (typeof fn !== "function") return null;
    return parseToolPayload(await fn.call(impl, args), suffix);
  }, {
    getNetworkInfo: typeof netInfoFn === "function" ? () => netInfoFn.call(impl) : null,
    isDisplayUnits: () => !!impl.sendAssetIsDisplayUnits,
  });
}

function createConfigMcpClient(server) {
  let conn = null;
  return wrapMcpClient(() => (conn ||= mcpConnect(server)), { allowedTools: server.allowedTools || null, defaultDisplayUnits: true });
}

function resolveTransportEndpoints(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("transportEndpoints must be an array of strings");
  return value.map(v => {
    if (typeof v !== "string" || !ENDPOINT_RE.test(v.trim())) throw new Error(`invalid RGB transport endpoint: ${v}`);
    return v.trim();
  });
}

function matchTransfer(transfers, proposal) {
  if (proposal.txid) {
    const byTx = transfers.find(tr => tr.txid === proposal.txid);
    if (byTx) return byTx;
  }
  const byRecipient = transfers.filter(tr => tr.recipient_id === proposal.to && (!tr.kind || tr.kind === "Send"));
  if (!byRecipient.length) return null;
  return byRecipient.sort((a, b) => Number(b.updated_at ?? b.created_at ?? b.idx ?? 0) - Number(a.updated_at ?? a.created_at ?? a.idx ?? 0))[0];
}

/** @param {{ mcpImpl?: any, fetchImpl?: typeof fetch }} [impls] @returns {import("../engine.mjs").RailAdapter} */
export function createRgbRail({ mcpImpl, fetchImpl = fetch } = {}) {
  return {
    rail: "rgb",
    async context(config) {
      const name = serverName(config);
      const server = config?.mcp?.[name];
      const nodeUrl = server?.env?.RLN_NODE_URL;
      let mcp;
      let explicitNetwork = null;
      if (mcpImpl) {
        if (Array.isArray(mcpImpl)) mcp = wrapToolList(mcpImpl);
        else if (Array.isArray(mcpImpl.tools)) {
          mcp = wrapToolList(mcpImpl.tools, { getNetworkInfo: mcpImpl.getNetworkInfo });
          if (mcpImpl.network) explicitNetwork = mcpImpl.network;
        } else {
          mcp = wrapMcpMethods(mcpImpl);
          if (mcpImpl.network) explicitNetwork = mcpImpl.network;
        }
      } else {
        if (!server) throw new Error(`RGB payments need mcp.${name} configured (see integrations/kaleido/README.md)`);
        if (!nodeUrl) throw new Error(`RGB payments need mcp.${name}.env.RLN_NODE_URL set to verify the node network`);
        mcp = createConfigMcpClient(server);
      }

      let network = "unknown";
      if (nodeUrl && !mcpImpl) {
        network = (await probeRlnNetwork(nodeUrl, fetchImpl)).network;
      } else if (mcp.getNetworkInfo) {
        const info = await mcp.getNetworkInfo();
        network = normalizeRgbNetwork(info?.network ?? info);
      } else if (explicitNetwork) {
        network = normalizeRgbNetwork(explicitNetwork);
      } else if (nodeUrl) {
        network = (await probeRlnNetwork(nodeUrl, fetchImpl)).network;
      }
      if (!TEST_NETWORKS.has(network)) throw new Error("financial execution is limited to RGB nodes on test networks");
      if (!mcpImpl && server?.env?.KALEIDO_NETWORK) {
        const configuredNet = normalizeRgbNetwork(server.env.KALEIDO_NETWORK);
        if (configuredNet !== "unknown" && configuredNet !== network) {
          throw new Error(`RGB node reports ${network}, contradicting KALEIDO_NETWORK=${server.env.KALEIDO_NETWORK}`);
        }
      }
      const nodeInfo = await mcp.getNodeInfo().catch(() => null);
      const identity = String(nodeInfo?.pubkey || nodeUrl || `rgb-${network}`);
      return { network, mcp, identity };
    },

    intent(input) {
      if (!input || typeof input !== "object") throw new Error("RGB transfer input object required");
      const assetId = String(input.assetId ?? input.asset_id ?? "").trim();
      if (!ASSET_ID_RE.test(assetId)) throw new Error("valid RGB assetId (rgb:...) is required");

      const invoiceArg = typeof input.invoice === "string" && input.invoice.trim() ? input.invoice.trim() : null;
      const recipientArg = typeof (input.recipientId ?? input.recipient_id) === "string" && (input.recipientId ?? input.recipient_id).trim()
        ? (input.recipientId ?? input.recipient_id).trim() : null;
      const parsed = parseRgbInvoiceDetails(invoiceArg || recipientArg);

      let recipientId;
      let recipientPrefix;
      let transportEndpoints;
      let expiresAt = null;
      if (parsed) {
        if (invoiceArg && recipientArg && RECIPIENT_RE.test(recipientArg) && recipientArg !== parsed.recipient_id) {
          throw new Error("recipientId does not match the RGB invoice");
        }
        if (parsed.kind === "wvout") throw new Error("witness (wvout) invoices are not supported; ask the receiver for a blinded (utxob) invoice");
        if (parsed.prefix === "bc") throw new Error("mainnet RGB invoices (bc:) are not allowed; use a test network invoice");
        if (parsed.contract_id && parsed.contract_id !== assetId) throw new Error(`RGB invoice is for asset ${parsed.contract_id}, not ${assetId}`);
        recipientId = parsed.recipient_id;
        recipientPrefix = parsed.prefix;
        expiresAt = parsed.expires_at;
        const explicitEndpoints = resolveTransportEndpoints(input.transportEndpoints ?? input.transport_endpoints);
        transportEndpoints = parsed.transport_endpoints.length ? parsed.transport_endpoints : explicitEndpoints;
      } else if (recipientArg) {
        const match = recipientArg.match(RECIPIENT_RE);
        if (!match) throw new Error("pass a full RGB invoice (rgb:...) or blinded utxob recipientId");
        const [, prefix, kind] = match;
        if (kind === "wvout") throw new Error("witness (wvout) recipients are not supported; ask the receiver for a blinded (utxob) invoice");
        if (prefix === "bc") throw new Error("mainnet RGB recipients (bc:) are not allowed; use a test network recipient");
        recipientId = recipientArg;
        recipientPrefix = prefix;
        transportEndpoints = resolveTransportEndpoints(input.transportEndpoints ?? input.transport_endpoints);
      } else {
        throw new Error("RGB invoice or blinded recipientId (utxob) is required");
      }

      let precision = null;
      if (input.precision != null && input.precision !== "") {
        precision = Number(input.precision);
        if (!Number.isSafeInteger(precision) || precision < 0 || precision > 18) {
          throw new Error("precision must be an integer between 0 and 18");
        }
      }

      const rawBaseAmount = input.baseAmount ?? input.rawUnits ?? input.baseUnits ?? null;
      const rawAmount = input.amount ?? input.displayAmount ?? null;
      if (rawBaseAmount != null) {
        parseUnits({ rawUnits: rawBaseAmount }, precision ?? 0);
      } else {
        if (rawAmount == null || rawAmount === "") throw new Error("RGB transfer amount is required");
        if (precision != null) parseUnits(rawAmount, precision);
        else parseUnits(rawAmount, 18, { maxUnits: null });
      }

      return {
        assetId,
        recipientId,
        recipientPrefix,
        transportEndpoints,
        amount: rawBaseAmount == null ? rawAmount : null,
        baseAmount: rawBaseAmount,
        precision,
        expiresAt,
        amountSats: 0,
      };
    },

    async prepare(ctx, intent) {
      const prefixes = INVOICE_PREFIXES[ctx.network];
      if (!prefixes || !prefixes.has(intent.recipientPrefix)) {
        throw new Error(`RGB recipient prefix "${intent.recipientPrefix}:" does not match node network ${ctx.network}`);
      }
      await ctx.mcp.refreshTransfers({ skip_sync: false }).catch(() => {});
      const assets = await ctx.mcp.listAssets();
      const asset = assets.find(a => a.asset_id === intent.assetId);
      if (!asset) throw new Error(`asset ${intent.assetId} is not held by this node`);
      const precision = asset.precision;
      if (!Number.isSafeInteger(precision) || precision < 0 || precision > 18) {
        throw new Error(`node reported invalid precision for ${intent.assetId}`);
      }
      if (intent.precision != null && intent.precision !== precision) {
        throw new Error(`precision mismatch for ${intent.assetId}: node reports ${precision}, intent specified ${intent.precision}`);
      }

      const units = intent.baseAmount != null
        ? parseUnits({ rawUnits: intent.baseAmount }, precision)
        : parseUnits(intent.amount, precision);
      const displayAmount = formatUnits(units, precision);
      if (displayAmount == null) throw new Error("failed to format RGB display amount");
      if (ctx.mcp.sendAssetIsDisplayUnits) {
        const roundTripped = BigInt(Math.round(Number(displayAmount) * (10 ** precision)));
        if (roundTripped !== units) {
          throw new Error("amount precision cannot be transmitted losslessly through kaleido-mcp display units");
        }
      }

      const spendable = BigInt(asset.balance?.spendable ?? 0);
      if (spendable < units) {
        throw new Error(`insufficient spendable ${asset.ticker || asset.asset_id} balance (have ${formatUnits(spendable, precision) || spendable}, need ${displayAmount})`);
      }

      const balances = await ctx.mcp.getBalances().catch(() => null);
      const balanceSats = Number(balances?.btc_onchain?.vanilla_spendable_sats ?? 0);

      return {
        wallet: ctx.identity,
        assetId: asset.asset_id,
        ticker: asset.ticker || asset.name || null,
        precision,
        displayAmount,
        baseUnits: Number(units),
        spendableBaseUnits: spendable.toString(),
        amountSats: 0,
        feeSats: 0,
        balanceSats: Number.isSafeInteger(balanceSats) && balanceSats >= 0 ? balanceSats : 0,
        to: intent.recipientId,
        transportEndpoints: intent.transportEndpoints,
        ...(intent.expiresAt ? { expiresAt: intent.expiresAt } : {}),
      };
    },

    conflicts(proposal, proposals) {
      const dup = proposals.some(p => railOf(p) === "rgb" && p.to === proposal.to && !SETTLED_ELSEWHERE.has(p.status));
      if (dup) return "this RGB recipient invoice already has an open or settled proposal";
      const reserved = proposals
        .filter(p => ACTIVE_STATES.has(p.status) && railOf(p) === "rgb" && p.wallet === proposal.wallet && p.assetId === proposal.assetId)
        .reduce((sum, p) => sum + BigInt(p.baseUnits), 0n);
      if (reserved + BigInt(proposal.baseUnits) > BigInt(proposal.spendableBaseUnits)) {
        return "asset spendable balance is already reserved by another proposal";
      }
      return null;
    },

    async live(ctx, p) {
      if (p.wallet !== ctx.identity) throw new Error("proposal was prepared for a different RGB node");
      const assets = await ctx.mcp.listAssets();
      const asset = assets.find(a => a.asset_id === p.assetId);
      if (!asset) throw new Error(`asset ${p.assetId} is no longer listed by the RGB node`);
      if (asset.precision !== p.precision) throw new Error(`asset precision changed for ${p.assetId}`);
      const spendable = BigInt(asset.balance?.spendable ?? 0);
      if (spendable < BigInt(p.baseUnits)) throw new Error("insufficient live spendable RGB balance");
      const balances = await ctx.mcp.getBalances().catch(() => null);
      const balanceSats = Number(balances?.btc_onchain?.vanilla_spendable_sats ?? p.balanceSats ?? 0);
      return { balanceSats: Number.isSafeInteger(balanceSats) && balanceSats >= 0 ? balanceSats : 0 };
    },

    reference: p => p.txid || (p.sendStartedAt ? p.to : null),

    async execute(ctx, p, record) {
      try { record({ sendStartedAt: new Date().toISOString() }, "sending"); }
      catch (err) { throw notExecuted(err); }
      // kaleido-mcp 0.5.0 rln_send_asset declares `amount` in display units and
      // scales by 10^precision internally; bitcode pre-validates exact lossless
      // round-trip in prepare() and verifies amount_raw against baseUnits here.
      const amountArg = ctx.mcp.sendAssetIsDisplayUnits ? Number(p.displayAmount) : p.baseUnits;
      const result = await ctx.mcp.sendAsset({
        asset_id: p.assetId,
        recipient_id: p.to,
        amount: amountArg,
        ...(p.transportEndpoints?.length ? { transport_endpoints: p.transportEndpoints } : {}),
      });
      if (result?.amount_raw != null && BigInt(result.amount_raw) !== BigInt(p.baseUnits)) {
        throw new Error(`node reported raw units ${result.amount_raw}, expected ${p.baseUnits}`);
      }
      return {
        status: "submitted",
        ...(result?.txid ? { txid: String(result.txid) } : {}),
      };
    },

    async reconcile(ctx, p) {
      await ctx.mcp.refreshTransfers({ skip_sync: false }).catch(() => {});
      const transfers = await ctx.mcp.listTransfers({ asset_id: p.assetId });
      const tr = matchTransfer(transfers, p);
      if (!tr) throw new Error("the node has no RGB transfer for this proposal yet");
      if (tr.amount_raw != null && BigInt(tr.amount_raw) !== BigInt(p.baseUnits)) {
        throw new Error("node reported a transfer amount different from the approved proposal");
      }
      const status = String(tr.status || "");
      const txidPatch = tr.txid ? { txid: String(tr.txid) } : {};
      if (status === "Settled") return { status: "confirmed", ...txidPatch };
      if (status === "Failed") return { status: "failed", failureReason: String(tr.error || tr.failure_reason || "Failed"), ...txidPatch };
      return { status: "submitted", ...txidPatch };
    },
  };
}
