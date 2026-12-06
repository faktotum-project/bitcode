// @ts-check
// One description of a proposal for every surface that shows it: tool
// results, the terminal review, and the Desktop confirmation card.

/** @param {any} p @returns {string[][]} */
export function proposalFields(p) {
  const rail = p.rail || "bitcoin";
  const fields = rail === "lightning"
    ? [["Node", p.wallet], ["Payee", p.to], ["Amount", `${p.amountSats} sats`], ["Fee limit", `up to ${p.feeLimitSats} sats`],
      ["Payment hash", p.paymentHash], ...(p.description ? [["Description", p.description]] : [])]
    : [["Wallet", p.wallet], ["Recipient", p.to], ["Amount", `${p.amountSats} sats`], ["Fee", `${p.feeSats} sats (${p.feeRate} sat/vB)`]];
  return [["Rail", `${rail} · ${p.network}`], ...fields, ["Policy version", String(p.policyVersion)], ["Expires", p.expiresAt], ["Proposal ID", p.id]];
}

export const executeHint = id => `Nothing was sent. A person reviews and pays it with \`bitcode finance execute ${id}\` in a terminal.`;

/** @param {any} p */
export function proposalText(p) {
  return [`Payment proposal prepared (${p.status})`, ...proposalFields(p).map(([label, value]) => `${label}: ${value}`), executeHint(p.id)].join("\n");
}
