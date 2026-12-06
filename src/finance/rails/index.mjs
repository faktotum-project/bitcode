// @ts-check
import { createBitcoinRail } from "./bitcoin.mjs";
import { createLightningRail } from "./lightning.mjs";
import { createCashuRail } from "./cashu.mjs";
import { createRgbRail } from "./rgb.mjs";
import { parseRgbInvoice } from "../../rgb/format.mjs";

const BOLT11 = /^(lightning:)?ln(bc|tb|tbs|bcrt)[0-9]*[munp]?1[02-9ac-hj-np-z]+$/i;
const RGB_RECIPIENT = /^[a-z0-9]+:(?:utxob|wvout):[A-Za-z0-9_~-]+$/;

export const isBolt11 = value => typeof value === "string" && BOLT11.test(value.trim());
export const isRgbTarget = value => typeof value === "string" && (!!parseRgbInvoice(value.trim()) || RGB_RECIPIENT.test(value.trim()));

/** @param {{ walletImpl?: any, apiImpl?: any, lndImpl?: any, cashuWalletImpl?: any, mintImpl?: any, mcpImpl?: any, fetchImpl?: typeof fetch }} [impls] */
export function createRails({ walletImpl, apiImpl, lndImpl, cashuWalletImpl, mintImpl, mcpImpl, fetchImpl } = {}) {
  return {
    bitcoin: createBitcoinRail({ walletImpl, apiImpl }),
    lightning: createLightningRail({ lndImpl }),
    cashu: createCashuRail({ walletImpl: cashuWalletImpl, mintImpl }),
    rgb: createRgbRail({ mcpImpl, fetchImpl }),
  };
}
