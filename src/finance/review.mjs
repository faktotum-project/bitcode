// @ts-check
// One description of a proposal for every surface that shows it: tool
// results, the terminal review, and the Desktop confirmation card.

function cashuFields(p) {
  if (p.action === "melt") {
    return [
      ["Action", "melt"],
      ["Mint", p.mintUrl],
      ...(p.to ? [["Payee", p.to]] : []),
      ["Amount", `${p.amountSats} sats`],
      ["Fee limit", `up to ${p.feeLimitSats} sats`],
      ["Payment hash", p.paymentHash],
      ...(p.meltQuoteId ? [["Melt quote", p.meltQuoteId]] : []),
      ...(p.description ? [["Description", p.description]] : []),
    ];
  }
  return [
    ["Action", "send"],
    ["Mint", p.mintUrl],
    ["Amount", `${p.amountSats} sats`],
    ["Fee", `${p.feeSats ?? 0} sats`],
    ...(p.locktimeSeconds != null ? [["Locktime", `${p.locktimeSeconds}s`]] : []),
  ];
}

/** @param {any} p @returns {string[][]} */
export function proposalFields(p) {
  const rail = p.rail || "bitcoin";
  const fields = rail === "lightning"
    ? [["Node", p.wallet], ["Payee", p.to], ["Amount", `${p.amountSats} sats`], ["Fee limit", `up to ${p.feeLimitSats} sats`],
      ["Payment hash", p.paymentHash], ...(p.description ? [["Description", p.description]] : [])]
    : rail === "cashu"
      ? cashuFields(p)
    : rail === "rgb"
      ? [["Node", p.wallet],
        ["Asset", p.ticker ? `${p.ticker} (${p.assetId})` : p.assetId],
        ["Amount", `${p.displayAmount}${p.ticker ? ` ${p.ticker}` : ""} (${p.baseUnits} base units)`],
        ["Recipient", p.to],
        ["Transport endpoints", Array.isArray(p.transportEndpoints) && p.transportEndpoints.length ? p.transportEndpoints.join(", ") : "(node default)"]]
      : [["Wallet", p.wallet], ["Recipient", p.to], ["Amount", `${p.amountSats} sats`], ["Fee", `${p.feeSats} sats (${p.feeRate} sat/vB)`]];
  return [["Rail", `${rail} · ${p.network}`], ...fields, ["Policy version", String(p.policyVersion)], ["Expires", p.expiresAt], ["Proposal ID", p.id]];
}

export const executeHint = id => `Nothing was sent. A person reviews and pays it with \`bitcode finance execute ${id}\` in a terminal.`;

/** @param {any} p */
export function proposalText(p) {
  return [`Payment proposal prepared (${p.status})`, ...proposalFields(p).map(([label, value]) => `${label}: ${value}`), executeHint(p.id)].join("\n");
}
