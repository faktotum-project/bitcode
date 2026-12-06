import test from "node:test";
import assert from "node:assert/strict";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { HDKey } from "@scure/bip32";
import { redactSecrets } from "../src/secrets.mjs";
import { runAgent } from "../src/agent.mjs";

const xprv = HDKey.fromMasterSeed(new Uint8Array(32).fill(7)).privateExtendedKey;

test("key material is redacted", () => {
  const phrase = generateMnemonic(wordlist, 128);
  assert.equal(redactSecrets(`backup: ${phrase}`).includes(phrase.split(" ")[5] + " " + phrase.split(" ")[6]), false);
  assert.match(redactSecrets(phrase.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n")), /\[redacted recovery phrase\]/);
  assert.equal(redactSecrets(`wpkh(${xprv}/84h/1h/0h/0/*)`), "wpkh([redacted extended private key]/84h/1h/0h/0/*)");
  assert.equal(redactSecrets("cVt4o7BGAig1UXywgGSmARhxMdzP5qvQsxKkSsc1XEkw3tDTQFpy"), "[redacted private key]");
  assert.equal(redactSecrets("5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ"), "[redacted private key]");
  assert.equal(redactSecrets("ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123"), "ANTHROPIC_API_KEY=[redacted credential]");
  assert.equal(redactSecrets("GH ghp_abcdefghijklmnopqrstuvwxyz0123456789"), "GH [redacted credential]");
  assert.equal(redactSecrets("http://user:hunter2@127.0.0.1:8332/"), "http://[redacted]@127.0.0.1:8332/");
  assert.match(redactSecrets("-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----"), /^\[redacted private key\]$/);
  const cashuV3 = "cashuAeyJ0b2tlbiI6W3sibWludCI6Imh0dHBzOi8vdGVzdG51dC5jYXNodS5zcGFjZSJ9XX0=";
  const cashuV4 = "cashuBo2F0gaJhaUgAmh8pMl5haXggZXhhbXBsZV9jYm9yX3Rva2VuX3BheWxvYWQ";
  assert.equal(redactSecrets(`send token: ${cashuV3}`), "send token: [redacted cashu token]");
  assert.equal(redactSecrets(`cashu:${cashuV4}`), "cashu:[redacted cashu token]");
  assert.equal(
    redactSecrets(JSON.stringify({ mint: "https://testnut.cashu.space", proofs: [{ id: "009a1f293253e41e", amount: 8, secret: "my-bearer-proof-secret", C: "02" + "ab".repeat(32) }, { id: "009a1f293253e41e", amount: 4, secret: "secret-without-c" }] })),
    JSON.stringify({ mint: "https://testnut.cashu.space", proofs: [{ id: "009a1f293253e41e", amount: 8, secret: "[redacted cashu proof secret]", C: "02" + "ab".repeat(32) }, { id: "009a1f293253e41e", amount: 4, secret: "[redacted cashu proof secret]" }] }),
  );
  assert.equal(redactSecrets('{"secret":"ordinary-non-proof-value"}'), '{"secret":"ordinary-non-proof-value"}');
});

test("ordinary output, addresses, transactions and invoices are kept", () => {
  for (const text of [
    "You can also use this tool to check the balance of any address on the network, then report back.",
    "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    "txid 4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b",
    "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn",
    "lntb10u1pjexampleinvoicestring",
    "cashuA_short",
    "cashu_decode_token",
    "https://mempool.space/signet/api/tx",
    "const tokens = [\"alpha\", \"beta\"]; // short word list",
  ]) assert.equal(redactSecrets(text), text);
});

test("tool results are redacted before the model, hooks and the transcript see them", async () => {
  const phrase = generateMnemonic(wordlist, 128);
  const messages = [], seen = [];
  let turn = 0;
  await runAgent({
    target: { spec: "fake" }, messages, system: "",
    tools: [{ name: "leaky", mutating: false, run: () => `descriptor wpkh(${xprv}/0/*)\nseed ${phrase}` }],
    hooks: { onToolEnd: (_, result) => seen.push(result) },
    callModelImpl: async ({ messages: sent }) => {
      if (turn++ === 0) return { text: "", toolCalls: [{ id: "1", name: "leaky", args: {} }] };
      seen.push(sent.find(m => m.role === "tool").content);
      return { text: "done", toolCalls: [] };
    },
  });
  const stored = messages.find(m => m.role === "tool").content;
  for (const text of [stored, ...seen]) {
    assert.equal(text.includes(xprv), false);
    assert.equal(text.includes(phrase), false);
    assert.match(text, /\[redacted extended private key\]/);
  }
});
