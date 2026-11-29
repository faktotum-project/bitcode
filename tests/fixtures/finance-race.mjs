import { appendFileSync } from "node:fs";
import { executeProposal, prepareProposal } from "../../src/finance/engine.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function fakeRail({ executions } = {}) {
  return {
    rail: "fake",
    context: () => ({ network: "testnet" }),
    intent: ({ to, amountSats }) => ({ to, amountSats: Number(amountSats) }),
    prepare: async (ctx, intent) => { await delay(20); return { wallet: "fake-wallet", to: intent.to, amountSats: intent.amountSats, feeSats: 10, balanceSats: 1_000_000 }; },
    live: async () => { await delay(50); return { balanceSats: 1_000_000 }; },
    reference: p => p.txid || null,
    execute: async (ctx, p, record) => {
      record({ txid: "f".repeat(64) }, "signed");
      if (executions) appendFileSync(executions, `${process.pid}\n`);
      return { status: "submitted", txid: "f".repeat(64) };
    },
    reconcile: async () => ({ status: "confirmed" }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, root, arg, executions] = process.argv.slice(2);
  const rail = fakeRail({ executions });
  try {
    const result = mode === "execute"
      ? await executeProposal({ fake: rail }, {}, arg, { root, approve: () => true })
      : await prepareProposal(rail, {}, { to: `tb1${process.pid}`, amountSats: arg }, { root });
    process.stdout.write(JSON.stringify({ ok: true, status: result.status }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message }));
  }
}
