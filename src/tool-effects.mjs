// @ts-check
// Every tool declares what it can change. The agent loop, approval prompts and
// read-only modes decide from this classification, not from tool names.
//
//   read          observes local files, chain data or node state; changes nothing
//   local-write   changes files, processes or local wallet state
//   node-state    changes state on a node or mint (invoices, quotes) without moving value
//   value-moving  can move funds; always needs a human approval, in every mode

export const TOOL_EFFECTS = Object.freeze(["read", "local-write", "node-state", "value-moving"]);

// Built-in tools that move value. A call to one of these names that the
// current request did not offer is denied like a refused payment, so a coding
// session cannot probe which wallet tools exist. tests/tool-effects.test.mjs
// checks this list against the effects the tool definitions declare.
export const VALUE_MOVING_TOOL_NAMES = Object.freeze(new Set([
  "wallet_send", "btc_broadcast", "ln_invoice_pay", "taproot_asset_send",
  "cashu_melt", "cashu_send", "cashu_pay_request", "cj_wallet_drain",
]));

/** @param {any} tool @returns {"read" | "local-write" | "node-state" | "value-moving"} */
export function toolEffect(tool) {
  if (!tool) return "local-write";
  if (tool.financial === true || tool.effect === "value-moving") return "value-moving";
  if (TOOL_EFFECTS.includes(tool.effect)) return tool.effect;
  return tool.mutating === false ? "read" : "local-write";
}

/** @param {any} tool */
export const isReadOnlyTool = tool => toolEffect(tool) === "read";

/** @param {any} tool */
export const requiresPaymentApproval = tool => toolEffect(tool) === "value-moving" || VALUE_MOVING_TOOL_NAMES.has(tool?.name);
