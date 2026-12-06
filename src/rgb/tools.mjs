// The RGB wallet tool set shared by the CLI's rgb profile and the desktop app:
// only the configured RGB node's MCP tools, every state change on the node
// behind the payment gate (with send_asset preparing proposals only), exact
// display balances, and sends whose recipient, precision, base units and asset
// are checked by bitcode code rather than trusted from the model or kaleido-mcp.
import { isMutating } from "../runtime.mjs";
import { prepareProposal } from "../finance/engine.mjs";
import { createRgbRail } from "../finance/rails/rgb.mjs";
import { proposalText } from "../finance/review.mjs";
import { createRgbFormatter, describeRgbSend, prepareRgbSend } from "./format.mjs";

export const rgbServer = config => config?.rgb?.mcpServer || "kaleido";

// Reads that report holdings. An RGB transfer only settles after both nodes
// refresh, so without it a finished send still shows the sender's whole
// allocation as unspendable and the receiver's as missing.
const HOLDINGS = /(list_assets|get_asset_balance|get_balances|list_transfers)$/;
const isRgbSendTool = tool => /(?:^|_)(?:rln|wdk)_send_asset$/.test(tool.name) || (!/liquid_send_asset$/.test(tool.name) && /send_asset$/.test(tool.name));

export function rgbTools(tools, config = {}, { root = process.cwd(), getNetworkInfo, fetchImpl, onProposal } = {}) {
  const server = rgbServer(config);
  const format = createRgbFormatter();
  const own = tools.filter(tool => tool.mcpServer === server);
  const refresh = own.find(tool => /refresh_transfers$/.test(tool.name));
  const rail = createRgbRail({ mcpImpl: { tools: own, getNetworkInfo }, fetchImpl });
  const knownMeta = () => (format.knownAssetIds().size ? format.assetsMap() : null);

  return own.map(tool => {
    if (isRgbSendTool(tool)) {
      return {
        ...tool,
        mutating: true,
        effect: "local-write",
        financial: false,
        description: "Prepare an RGB asset transfer proposal (test networks only). Validates the asset, converts display units to exact integer base units from the node's precision, and reserves spendable balance under the spending policy, but sends nothing: a human reviews and executes it with `bitcode finance execute <id>` or the Desktop confirmation card.",
        prepare: args => prepareRgbSend(args, knownMeta()),
        preview: args => {
          const prepared = prepareRgbSend(args, knownMeta()), asset = format.asset(prepared.asset_id);
          return { amount: prepared.amount, unit: asset?.ticker || null, assetId: prepared.asset_id, recipientId: prepared.recipient_id, endpoints: prepared.transport_endpoints || [] };
        },
        readback: args => {
          try { const prepared = prepareRgbSend(args, knownMeta()); return describeRgbSend(prepared, format.asset(prepared.asset_id)); }
          catch (err) { return `Will be refused: ${err.message}`; }
        },
        run: async args => {
          const prepared = prepareRgbSend(args, knownMeta());
          const proposal = await prepareProposal(rail, config, {
            assetId: prepared.asset_id,
            invoice: args?.invoice,
            recipientId: prepared.recipient_id,
            transportEndpoints: prepared.transport_endpoints,
            amount: prepared.amount,
            baseAmount: prepared.base_amount ?? prepared.baseAmount ?? prepared.raw_units ?? prepared.rawUnits,
          }, { root });
          onProposal?.(proposal);
          return proposalText(proposal);
        },
      };
    }
    return {
      ...tool,
      ...(isMutating(tool) ? { financial: true } : {}),
      run: async (args, options) => {
        if (refresh && HOLDINGS.test(tool.name)) await refresh.run({}, options).catch(() => {});
        return format(await tool.run(args, options), args);
      },
    };
  });
}
