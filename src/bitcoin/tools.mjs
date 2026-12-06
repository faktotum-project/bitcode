// Bitcoin agent tools: chain, mempool, fees, full-node RPC, and the wallet.
// Bound to the active network resolved from config.
import { resolveNetwork } from "./network.mjs";
import { esplora } from "./esplora.mjs";
import { bitcoinRpc } from "./rpc.mjs";
import { wallet } from "./wallet.mjs";
import { Address } from '@scure/btc-signer';
import { prepareBitcoin } from "../finance/bitcoin.mjs";
import { proposalText } from "../finance/review.mjs";

const btcOf = (sats) => (Number(sats) / 1e8).toFixed(8) + " BTC";

// bitcoin_rpc forwards only methods that read chain, mempool, network or
// mining state, or decode data passed in. Wallet, key, send, broadcast and
// node-control methods stay with the wallet tools and `bitcode finance`.
export const READ_ONLY_RPC_METHODS = Object.freeze(new Set([
  "getbestblockhash", "getblock", "getblockchaininfo", "getblockcount", "getblockfilter", "getblockhash",
  "getblockheader", "getblockstats", "getchaintips", "getchaintxstats", "getdeploymentinfo", "getdifficulty",
  "getmempoolancestors", "getmempooldescendants", "getmempoolentry", "getmempoolinfo", "getrawmempool",
  "gettxout", "gettxoutproof", "gettxoutsetinfo", "gettxspendingprevout", "verifytxoutproof",
  "getconnectioncount", "getnettotals", "getnetworkinfo", "getnodeaddresses", "getpeerinfo",
  "getmininginfo", "getnetworkhashps", "estimatesmartfee",
  "getrawtransaction", "decoderawtransaction", "decodescript", "decodepsbt", "analyzepsbt", "testmempoolaccept",
  "getdescriptorinfo", "deriveaddresses", "validateaddress", "getindexinfo",
  "getmemoryinfo", "getrpcinfo", "uptime", "getzmqnotifications", "help",
]));

export function assertReadOnlyRpc(method) {
  if (typeof method !== "string" || !READ_ONLY_RPC_METHODS.has(method.toLowerCase()))
    throw new Error(`bitcoin_rpc only allows read-only methods; "${method}" is not one of them. Use the wallet tools for wallet actions and \`bitcode finance\` for payments.`);
  return method.toLowerCase();
}

export function bitcoinTools(config, { root = process.cwd() } = {}) {
  const ctx = resolveNetwork(config);
  const api = esplora(ctx.esploraUrl);
  const w = wallet(ctx);

  return [
    {
      name: "btc_fees",
      mutating: false,
      description: "Recommended Bitcoin fee rates (sat/vB) for the active network.",
      parameters: { type: "object", properties: {} },
      run: async () => {
        const f = await api.feesRecommended();
        return `network ${ctx.name}\nfastest ${f.fastestFee} · 30min ${f.halfHourFee} · 1h ${f.hourFee} · economy ${f.economyFee} · min ${f.minimumFee} (sat/vB)`;
      },
    },
    {
      name: "btc_mempool",
      mutating: false,
      description: "Mempool summary for the active network: tx count, virtual size, total fees, chain tip.",
      parameters: { type: "object", properties: {} },
      run: async () => {
        const [m, tip] = await Promise.all([api.mempool(), api.tipHeight()]);
        return `network ${ctx.name} · tip height ${tip}\nmempool ${m.count} txs · ${(m.vsize / 1e6).toFixed(2)} MvB · ${btcOf(m.total_fee)} total fees`;
      },
    },
    {
      name: "btc_tx",
      mutating: false,
      description: "Look up a transaction by txid: confirmation status, fee, size, in/out counts.",
      parameters: {
        type: "object",
        properties: { txid: { type: "string" } },
        required: ["txid"],
      },
      run: async ({ txid }) => {
        const t = await api.tx(txid);
        const outTotal = t.vout.reduce((s, o) => s + o.value, 0);
        const status = t.status?.confirmed
          ? `confirmed in block ${t.status.block_height}`
          : "unconfirmed (in mempool)";
        return `tx ${txid}\n${status}\nfee ${t.fee} sats · ${Math.round(t.weight / 4)} vB · ${t.vin.length} in / ${t.vout.length} out · ${btcOf(outTotal)} out`;
      },
    },
    {
      name: "btc_address",
      mutating: false,
      description: "Address summary: balance, utxo count, and total tx count.",
      parameters: {
        type: "object",
        properties: { address: { type: "string" } },
        required: ["address"],
      },
      run: async ({ address }) => {
        try { Address(ctx.net).decode(address); }
        catch { throw new Error(`Address is invalid or belongs to a different Bitcoin network (active: ${ctx.name}). Confirm the address and network before querying; no request was sent.`); }
        const [a, utxos] = await Promise.all([api.address(address), api.utxos(address)]);
        const bal =
          a.chain_stats.funded_txo_sum +
          a.mempool_stats.funded_txo_sum -
          a.chain_stats.spent_txo_sum -
          a.mempool_stats.spent_txo_sum;
        return `address ${address} (${ctx.name})\nbalance ${btcOf(bal)} · ${utxos.length} utxos · ${a.chain_stats.tx_count} confirmed txs`;
      },
    },
    {
      name: "btc_block",
      mutating: false,
      description: "Block info. With no args returns the chain tip; otherwise pass height or hash.",
      parameters: {
        type: "object",
        properties: { height: { type: "number" }, hash: { type: "string" } },
      },
      run: async ({ height, hash }) => {
        if (height == null && !hash) hash = await api.tipHash();
        else if (height != null && !hash) hash = await api.blockHashByHeight(height);
        const b = await api.block(hash);
        return `block ${b.height}\nhash ${b.id}\n${b.tx_count} txs · ${(b.size / 1e6).toFixed(2)} MB · ${new Date(b.timestamp * 1000).toISOString()}`;
      },
    },
    {
      name: "btc_broadcast",
      mutating: true,
      effect: "value-moving",
      description: "Broadcast a raw signed transaction (hex) to the network. Returns the txid.",
      parameters: {
        type: "object",
        properties: { hex: { type: "string" } },
        required: ["hex"],
      },
      run: async ({ hex }) => `broadcast accepted · txid ${await api.broadcast(hex)}`,
    },
    {
      name: "bitcoin_rpc",
      mutating: false,
      description:
        "Call a read-only JSON-RPC method on the local Bitcoin Core node: chain, block, mempool, network, mining and fee queries, and decoding (e.g. getblockchaininfo, getmempoolinfo, estimatesmartfee, decodepsbt). Wallet, send and node-control methods are refused.",
      parameters: {
        type: "object",
        properties: {
          method: { type: "string" },
          params: { type: "array", items: {} },
        },
        required: ["method"],
      },
      run: async ({ method, params = [] }) => {
        const r = await bitcoinRpc(ctx, assertReadOnlyRpc(method), params);
        return typeof r === "string" ? r : JSON.stringify(r, null, 2).slice(0, 4000);
      },
    },
    {
      name: "wallet_create",
      mutating: true,
      description:
        "Create a new HD wallet (BIP84) for the active network. Refuses when a wallet already exists. The seed never passes through this tool: the user backs it up with `bitcode wallet seed` and restores one with `bitcode wallet import`.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      run: () => {
        const r = w.create();
        return `wallet created for ${ctx.name}\nfile ${r.file}\naddress[0] ${r.address0}\ndescriptor ${r.descriptor}\nTell the user to back up the seed now by running \`bitcode wallet seed\` in a terminal.`;
      },
    },
    {
      name: "wallet_info",
      mutating: false,
      description: "Show the wallet's network, first receive address, and balance.",
      parameters: {
        type: "object",
        properties: { gap: { type: "integer", minimum: 1, maximum: 1000 } },
      },
      run: async ({ gap = 10 }) => {
        const b = await w.balance({ gap });
        return `wallet ${b.network}\nreceive ${b.address0}\nbalance ${b.btc.toFixed(8)} BTC (${b.sats} sats) · ${b.utxos} utxos`;
      },
    },
    {
      name: "wallet_descriptor",
      mutating: false,
      description:
        "Show the wallet's output descriptor (public, safe to share — contains no private key material). Import into Bitcoin Core as watch-only with importdescriptors.",
      parameters: { type: "object", properties: {} },
      run: () => {
        if (!w.exists()) throw new Error(`no ${ctx.name} wallet. Run wallet_create first.`);
        return `network ${ctx.name}\ndescriptor ${w.descriptor()}`;
      },
    },
    {
      name: "wallet_new_address",
      mutating: false,
      description: "Return a receive address for the wallet at the given index (default 0).",
      parameters: {
        type: "object",
        properties: { index: { type: "integer", minimum: 0, maximum: 2147483647 } },
      },
      run: ({ index = 0 }) => `receive[${index}] (${ctx.name}): ${w.receiveAddress(index)}`,
    },
    {
      name: "wallet_send",
      mutating: true,
      description:
        "Prepare an on-chain payment proposal from the wallet (test networks with a local Esplora only). It reserves the inputs and the budget under the spending policy but signs and sends nothing: a person reviews and pays it with `bitcode finance execute <id>`. amount_sats in satoshis; fee_rate defaults to the 30-min estimate.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string" },
          amount_sats: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          fee_rate: { type: "number", exclusiveMinimum: 0 },
        },
        required: ["to", "amount_sats"],
        additionalProperties: false,
      },
      run: async ({ to, amount_sats, fee_rate }) =>
        proposalText(await prepareBitcoin(config, { to, amountSats: amount_sats, feeRate: fee_rate, root })),
    },
  ];
}
