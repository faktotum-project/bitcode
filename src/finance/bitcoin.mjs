// @ts-check
import { executeProposal, prepareProposal, reconcileProposal, recoverProposal } from "./engine.mjs";
import { createBitcoinRail } from "./rails/bitcoin.mjs";

export { financeStatus, setFinancePolicy } from "./engine.mjs";

const railsWith = impls => ({ bitcoin: createBitcoinRail(impls) });

/**
 * @param {any} config
 * @param {{ to?: string, amountSats?: number | string, feeRate?: number | string, root?: string, now?: Date, walletImpl?: any, apiImpl?: any }} [options]
 */
export function prepareBitcoin(config, { to, amountSats, feeRate, root = process.cwd(), now = new Date(), walletImpl, apiImpl } = {}) {
  return prepareProposal(createBitcoinRail({ walletImpl, apiImpl }), config, { to, amountSats, feeRate }, { root, now });
}

/**
 * @param {any} config
 * @param {string} id
 * @param {{ approve?: (proposal: any) => unknown, root?: string, walletImpl?: any, apiImpl?: any, now?: Date }} [options]
 */
export function executeBitcoin(config, id, { approve, root = process.cwd(), walletImpl, apiImpl, now = new Date() } = {}) {
  return executeProposal(railsWith({ walletImpl, apiImpl }), config, id, { approve, root, now });
}

/**
 * @param {any} config
 * @param {string} id
 * @param {{ root?: string, apiImpl?: any }} [options]
 */
export function reconcileBitcoin(config, id, { root = process.cwd(), apiImpl } = {}) {
  return reconcileProposal(railsWith({ apiImpl }), config, id, { root });
}

export function recoverBitcoinOperation(id, { root = process.cwd() } = {}) {
  return recoverProposal(railsWith({}), id, { root });
}
