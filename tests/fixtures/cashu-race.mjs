import { appendFileSync } from "node:fs";
import { executeProposal, prepareProposal } from "../../src/finance/engine.mjs";
import { createCashuRail } from "../../src/finance/rails/cashu.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function raceCashuRail({ executions, balanceSats = 100_000 } = {}) {
  const walletImpl = {
    balance: async () => {
      await delay(20);
      return balanceSats;
    },
    send: async (amountSats) => {
      await delay(50);
      if (executions) appendFileSync(executions, `${process.pid}\n`);
      return `cashuA${"a".repeat(32)}_${amountSats}_${process.pid}`;
    },
    melt: async () => {
      await delay(50);
      if (executions) appendFileSync(executions, `${process.pid}\n`);
      return { status: "PAID", feePaidSats: 2, preimage: "cc".repeat(32) };
    },
  };
  const mintImpl = {
    info: async () => ({ name: "Race Mint", nuts: { 4: {}, 5: {} } }),
    meltQuote: async ({ request }) => {
      await delay(20);
      return { quote: `q_${process.pid}_${request.slice(-6)}`, amount: 5_000, fee_reserve: 50, expiry: Math.floor(Date.now() / 1000) + 600 };
    },
  };
  return createCashuRail({ walletImpl, mintImpl });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, root, arg, extra] = process.argv.slice(2);
  const config = { cashu: { network: "testnet", mintUrl: "https://mint.race.test", workDir: "/tmp/cashu-race" } };
  try {
    let result;
    if (mode === "execute") {
      const rail = raceCashuRail({ executions: extra });
      result = await executeProposal({ cashu: rail }, config, arg, { root, approve: () => true });
    } else if (mode === "prepare-send") {
      const rail = raceCashuRail({ balanceSats: Number(extra || 100_000) });
      result = await prepareProposal(rail, config, { action: "send", amountSats: Number(arg) }, { root });
    } else if (mode === "prepare-melt") {
      const rail = raceCashuRail({ balanceSats: Number(extra || 100_000) });
      result = await prepareProposal(rail, config, { action: "melt", invoice: arg }, { root });
    } else {
      throw new Error(`unknown mode ${mode}`);
    }
    process.stdout.write(JSON.stringify({ ok: true, status: result.status, id: result.id }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message }));
  }
}
