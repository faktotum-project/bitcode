import test from "node:test";
import assert from "node:assert/strict";
import { toolEffect, isReadOnlyTool, requiresPaymentApproval, VALUE_MOVING_TOOL_NAMES } from "../src/tool-effects.mjs";
import { isMutating } from "../src/runtime.mjs";
import { bitcoinTools } from "../src/bitcoin/tools.mjs";
import { lightningTools } from "../src/lightning/tools.mjs";
import { cashuTools } from "../src/cashu/tools.mjs";
import { coinjoinTools } from "../src/coinjoin/tools.mjs";

const config = { bitcoin: { network: "signet", esploraUrl: "http://127.0.0.1:1" } };
const builtInFinanceTools = () => [
  ...bitcoinTools(config),
  ...lightningTools({ lnd: { restUrl: "https://127.0.0.1:1", macaroonHex: "00" }, tapd: { restUrl: "https://127.0.0.1:1", macaroonHex: "00" } }),
  ...cashuTools(config),
  ...coinjoinTools(config),
];

test("the value-moving name list matches the effects declared by built-in tools", () => {
  const declared = builtInFinanceTools().filter(t => toolEffect(t) === "value-moving").map(t => t.name).sort();
  assert.deepEqual(declared, [...VALUE_MOVING_TOOL_NAMES].sort());
});

test("wallet_send, ln_invoice_pay, cashu_send and cashu_melt only prepare proposals", () => {
  const tools = builtInFinanceTools();
  for (const name of ["wallet_send", "ln_invoice_pay", "cashu_send", "cashu_melt"]) {
    const tool = tools.find(t => t.name === name);
    assert.equal(toolEffect(tool), "local-write");
    assert.match(tool.description, /bitcode finance execute/);
    assert.equal(tool.parameters.properties.broadcast, undefined);
  }
});

test("effects fall back to the legacy mutating and financial flags", () => {
  assert.equal(toolEffect({ mutating: false }), "read");
  assert.equal(toolEffect({}), "local-write");
  assert.equal(toolEffect(undefined), "local-write");
  assert.equal(toolEffect({ mutating: false, financial: true }), "value-moving");
  assert.equal(toolEffect({ mutating: false, effect: "node-state" }), "node-state");
  assert.equal(toolEffect({ effect: "unknown", mutating: false }), "read");
});

test("only read tools count as non-mutating; payments always need approval", () => {
  assert.equal(isMutating({ mutating: false, effect: "node-state" }), true);
  assert.equal(isReadOnlyTool({ mutating: false }), true);
  assert.equal(requiresPaymentApproval({ name: "btc_broadcast" }), true);
  assert.equal(requiresPaymentApproval({ name: "custom", effect: "value-moving" }), true);
  assert.equal(requiresPaymentApproval({ name: "ln_invoice_create", effect: "node-state" }), false);
});

test("invoice creation changes node state and is hidden from read-only runs", () => {
  const invoice = builtInFinanceTools().find(t => t.name === "ln_invoice_create");
  assert.equal(toolEffect(invoice), "node-state");
  assert.equal(isReadOnlyTool(invoice), false);
});
