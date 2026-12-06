// @ts-check
import { createBitcoinRail } from "./bitcoin.mjs";
import { createLightningRail } from "./lightning.mjs";
import { createCashuRail } from "./cashu.mjs";

const BOLT11 = /^(lightning:)?ln(bc|tb|tbs|bcrt)[0-9]*[munp]?1[02-9ac-hj-np-z]+$/i;

export const isBolt11 = value => typeof value === "string" && BOLT11.test(value.trim());

/** @param {{ walletImpl?: any, apiImpl?: any, lndImpl?: any, cashuWalletImpl?: any, mintImpl?: any }} [impls] */
export function createRails({ walletImpl, apiImpl, lndImpl, cashuWalletImpl, mintImpl } = {}) {
  return {
    bitcoin: createBitcoinRail({ walletImpl, apiImpl }),
    lightning: createLightningRail({ lndImpl }),
    cashu: createCashuRail({ walletImpl: cashuWalletImpl, mintImpl }),
  };
}
