// @ts-check
import { financeStatus, prepareProposal } from "./engine.mjs";
import { createRails } from "./rails/index.mjs";
import { rgbServer } from "../rgb/tools.mjs";

export function assertFinanceModel(target) {
  if (target.provider?.api !== "openai") throw new Error("finance mode requires a local OpenAI-compatible model endpoint");
  const endpoint = new URL(target.provider.baseURL);
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname) || endpoint.username || endpoint.password)
    throw new Error("finance mode requires a loopback HTTP model endpoint");
}

export function financeAgentTools(config, root = process.cwd(), rails = createRails()) {
  /** @type {any[]} */
  const tools = [
    {
      name: "finance_status", mutating: false,
      description: "Show the spending policy and proposal statuses on every rail; no signing or payment capability.",
      parameters: { type: "object", properties: {} },
      run: () => financeStatus({ root }),
    },
    {
      name: "finance_prepare", mutating: true,
      description: "Prepare an unsigned Bitcoin testnet payment proposal under deterministic limits. Returns a proposal ID for separate human review; cannot sign or broadcast.",
      parameters: { type: "object", properties: {
        to: { type: "string", minLength: 1 },
        amount_sats: { type: "integer", minimum: 1 },
        fee_rate: { type: "number", exclusiveMinimum: 0 },
      }, required: ["to", "amount_sats"], additionalProperties: false },
      run: ({ to, amount_sats, fee_rate }) => prepareProposal(rails.bitcoin, config, { to, amountSats: amount_sats, feeRate: fee_rate }, { root }),
    },
  ];
  if (config.lightning?.lndRestUrl) tools.push({
    name: "finance_prepare_invoice", mutating: true,
    description: "Prepare a proposal to pay a BOLT11 invoice from the test Lightning node, with a fee maximum. Returns a proposal ID for separate human review; cannot pay.",
    parameters: { type: "object", properties: {
      invoice: { type: "string", minLength: 1 },
      max_fee_sats: { type: "integer", minimum: 0 },
    }, required: ["invoice"], additionalProperties: false },
    run: ({ invoice, max_fee_sats }) => prepareProposal(rails.lightning, config, { invoice, maxFeeSats: max_fee_sats }, { root }),
  });
  if (config.cashu) tools.push(
    {
      name: "finance_prepare_cashu_send", mutating: true,
      description: "Prepare a proposal to emit Cashu ecash tokens from the test mint under deterministic limits. Returns a proposal ID for separate human review; emits no token.",
      parameters: { type: "object", properties: {
        amount_sats: { type: "integer", minimum: 1 },
        locktime_seconds: { type: "integer", minimum: 1 },
      }, required: ["amount_sats"], additionalProperties: false },
      run: ({ amount_sats, locktime_seconds }) => prepareProposal(rails.cashu, config, { action: "send", amountSats: amount_sats, locktimeSeconds: locktime_seconds }, { root }),
    },
    {
      name: "finance_prepare_cashu_melt", mutating: true,
      description: "Prepare a proposal to pay a BOLT11 invoice by melting Cashu tokens at the test mint, with a fee maximum. Returns a proposal ID for separate human review; cannot pay.",
      parameters: { type: "object", properties: {
        invoice: { type: "string", minLength: 1 },
        max_fee_sats: { type: "integer", minimum: 0 },
      }, required: ["invoice"], additionalProperties: false },
      run: ({ invoice, max_fee_sats }) => prepareProposal(rails.cashu, config, { action: "melt", invoice, maxFeeSats: max_fee_sats }, { root }),
    },
  );
  if (config.mcp?.[rgbServer(config)]) tools.push({
    name: "finance_prepare_rgb", mutating: true,
    description: "Prepare an RGB asset transfer proposal on a verified test node with exact base-unit conversion. Returns a proposal ID for separate human review; cannot send.",
    parameters: { type: "object", properties: {
      asset_id: { type: "string", minLength: 1 },
      invoice: { type: "string", minLength: 1 },
      amount: { type: ["string", "number"] },
    }, required: ["asset_id", "invoice", "amount"], additionalProperties: false },
    run: ({ asset_id, invoice, amount }) => prepareProposal(rails.rgb, config, { assetId: asset_id, invoice, amount }, { root }),
  });
  return tools;
}
