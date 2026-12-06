import readline from "node:readline";
import { agentLimits } from "../agent.mjs";
import { resolveNetwork } from "../bitcoin/network.mjs";
import { wallet } from "../bitcoin/wallet.mjs";
import { financeBox, reviewCard } from "../cli-brand.mjs";
import { assertFinanceModel, financeAgentTools } from "../finance/agent.mjs";
import { executeProposal, financeStatus, prepareProposal, reconcileProposal, recoverProposal, setFinancePolicy } from "../finance/engine.mjs";
import { createRails, isBolt11, isRgbTarget } from "../finance/rails/index.mjs";
import { proposalFields } from "../finance/review.mjs";
import { recoverFinanceLock } from "../finance/store.mjs";
import { closeMcpConnections } from "../mcp.mjs";
import { satLang } from "../sat-states.mjs";
import { detectCaps } from "../term-caps.mjs";
import * as t from "../theme.mjs";
import { question, readSecret } from "../tui.mjs";
import { out, printData, runWithInterrupt } from "./runtime.mjs";

// ---- wallet command (human-only; never exposed as an agent tool) ----

export async function walletCommand(sub, config) {
  const ctx = resolveNetwork(config);
  const w = wallet(ctx);

  if (sub === "seed") {
    if (!w.exists()) {
      out(t.danger(`no ${ctx.name} wallet at ${w.file}. Ask the agent to run wallet_create, or restore one with bitcode wallet import.`));
      process.exit(1);
    }
    out(t.danger("This reveals your wallet's secret recovery phrase."));
    out(t.danger("Anyone who sees it can steal every coin this wallet holds or will ever hold."));
    out("");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = await new Promise((resolve) =>
      rl.question(`Type "${ctx.name}" to confirm you want to display it: `, resolve),
    );
    rl.close();
    if (ans.trim() !== ctx.name) {
      out(t.faint("aborted"));
      return;
    }
    out("");
    out(t.label(`${ctx.name} wallet seed`));
    out(w.revealMnemonic());
    out("");
    return;
  }

  if (sub === "import") {
    if (!process.stdin.isTTY) throw new Error("bitcode wallet import needs an interactive terminal");
    if (w.exists()) throw new Error(`a ${ctx.name} wallet already exists at ${w.file}; move it away before importing another seed`);
    out(t.faint(`Restoring a ${ctx.name} wallet. The recovery phrase stays in this terminal and is never shown to the agent.`));
    const mnemonic = await readSecret({ prompt: "Recovery phrase (12-24 words): " });
    if (!mnemonic) { out(t.faint("aborted")); return; }
    const r = w.importMnemonic(mnemonic.toLowerCase().split(/\s+/).join(" "));
    out(t.ok(`wallet restored for ${ctx.name}`));
    out(`file ${r.file}\naddress[0] ${r.address0}`);
    return;
  }

  out(t.danger(`unknown wallet subcommand: ${sub || "(none)"}`));
  out(t.faint("usage: bitcode wallet seed | bitcode wallet import"));
  process.exit(1);
}

export async function financeCommand(args, config, opts) {
  const [sub, ...values] = args;
  try {
    if (sub === "status") {
      const caps = detectCaps();
      return process.stdout.isTTY && !opts.json && caps.level !== "text"
        ? out(financeBox(financeStatus(), caps, satLang()))
        : printData(financeStatus(), opts);
    }
    if (sub === "policy") {
      if (!process.stdin.isTTY || opts.json || values.length !== 4) {
        throw new Error("usage (interactive terminal): bitcode finance policy <max-payment-sats> <daily-limit-sats> <max-fee-sats> <min-reserve-sats>");
      }
      const [maxPaymentSats, dailyLimitSats, maxFeeSats, minReserveSats] = values;
      const policy = { maxPaymentSats, dailyLimitSats, maxFeeSats, minReserveSats };
      out(`Financial policy (sats): ${JSON.stringify(policy)}`);
      if ((await question('Type "SET POLICY" to apply: ')).trim() !== "SET POLICY") return out("cancelled");
      return printData(setFinancePolicy(policy), opts);
    }
    if (sub === "prepare") {
      const rails = createRails();
      const [target, ...rest] = values;
      if (target === "cashu") {
        const [action, arg, opt] = rest;
        if (action === "send" && rest.length >= 2 && rest.length <= 3) {
          return printData(await prepareProposal(rails.cashu, config, { action: "send", amountSats: arg, locktimeSeconds: opt }), opts);
        }
        if (action === "melt" && rest.length >= 2 && rest.length <= 3) {
          return printData(await prepareProposal(rails.cashu, config, { action: "melt", invoice: arg.replace(/^lightning:/i, ""), maxFeeSats: opt }), opts);
        }
        throw new Error("usage: bitcode finance prepare cashu send <amount-sats> [locktime-seconds] | cashu melt <bolt11-invoice> [max-fee-sats]");
      }
      if (isBolt11(target)) {
        if (rest.length > 1) throw new Error("usage: bitcode finance prepare <bolt11-invoice> [max-fee-sats]");
        return printData(await prepareProposal(rails.lightning, config, { invoice: target.replace(/^lightning:/i, ""), maxFeeSats: rest[0] }), opts);
      }
      if (isRgbTarget(target) || isRgbTarget(values[1])) {
        if (values.length !== 3) throw new Error("usage: bitcode finance prepare <rgb-invoice> <asset-id> <amount>");
        const [invoice, assetId, amount] = isRgbTarget(target) ? values : [values[1], values[0], values[2]];
        return printData(await prepareProposal(rails.rgb, config, { assetId, invoice, amount }), opts);
      }
      if (values.length < 2 || values.length > 3) {
        throw new Error("usage: bitcode finance prepare <address> <amount-sats> [fee-rate-sat/vB] | <bolt11-invoice> [max-fee-sats] | cashu <send|melt> ... | <rgb-invoice> <asset-id> <amount>");
      }
      return printData(await prepareProposal(rails.bitcoin, config, { to: values[0], amountSats: values[1], feeRate: values[2] }), opts);
    }
    if (sub === "execute") {
      if (!process.stdin.isTTY || opts.json || values.length !== 1) {
        throw new Error("finance execute requires an interactive terminal and a proposal id");
      }
      const result = await executeProposal(createRails(), config, values[0], {
        approve: async (proposal) => {
          const caps = detectCaps();
          if (caps.level !== "text") out("\n" + reviewCard(proposal, caps, satLang()));
          else {
            out(`\nReview ${proposal.rail} payment:`);
            for (const [label, value] of proposalFields(proposal)) out(`  ${label}: ${value}`);
          }
          out("Paying can move funds. An uncertain result will not be retried automatically.");
          const answer = await question("Type the full proposal ID to approve: ");
          return answer.trim() === proposal.id;
        },
      });
      return printData(result, opts);
    }
    if (sub === "reconcile") {
      if (values.length !== 1) throw new Error("usage: bitcode finance reconcile <proposal-id>");
      return printData(await reconcileProposal(createRails(), config, values[0]), opts);
    }
    if (sub === "recover") {
      if (!process.stdin.isTTY || opts.json || values.length !== 1) {
        throw new Error("finance recover requires an interactive terminal and a proposal id");
      }
      const proposal = financeStatus().proposals.find((p) => p.id === values[0]);
      if (!proposal || proposal.status !== "executing") throw new Error("proposal is not in executing state");
      const ref = proposal.txid
        || (proposal.sendStartedAt && (proposal.meltQuoteId || proposal.paymentHash || proposal.tokenHash || proposal.to || proposal.id))
        || "none recorded";
      out(`Interrupted ${proposal.rail} proposal ${proposal.id}\nReference: ${ref}`);
      if ((await question("Type the full proposal ID to recover its state: ")).trim() !== proposal.id) return out("cancelled");
      return printData(recoverProposal(createRails(), proposal.id), opts);
    }
    if (sub === "unlock") {
      if (!process.stdin.isTTY || opts.json || values.length) throw new Error("finance unlock requires an interactive terminal");
      if ((await question('Type "UNLOCK" after inspecting the process: ')).trim() !== "UNLOCK") return out("cancelled");
      return out(recoverFinanceLock() ? "stale lock removed; inspect finance status and reconcile uncertain payments" : "no lock present");
    }
    throw new Error("usage: bitcode finance <status|policy|prepare|execute|reconcile|recover|unlock>");
  } finally {
    await closeMcpConnections();
  }
}

export async function runFinanceOneShot({ target, config, opts, root }) {
  if (!opts.prompt || opts.resume || opts.command) {
    throw new Error("--finance requires a fresh one-shot prompt and does not accept --resume");
  }
  assertFinanceModel(target);
  const ctx = resolveNetwork(config);
  const messages = [{ role: "user", content: opts.prompt }];
  const system = `You are bitcode's local financial proposal assistant on Bitcoin ${ctx.name}${config.lightning?.lndRestUrl ? " and its test Lightning node" : ""}. You can inspect policy and prepare unsigned proposals only. Never claim a payment has been sent. For execution, tell the human to review and run bitcode finance execute <proposal-id> in an interactive terminal. Do not ask for seeds, keys, macaroons or credentials.`;
  const tools = financeAgentTools(config, root);
  const answer = await runWithInterrupt({
    target,
    system,
    messages,
    tools,
    fallbacks: [],
    hooks: { approve: () => true },
    limits: agentLimits(config),
    readOnly: opts.readOnly,
  });
  if (opts.json) {
    return printData({
      status: "completed",
      answer,
      payment_status: "not_sent",
      model: target.spec,
      profile: "finance",
      events: messages.filter((m) => m.role === "tool").map((m) => ({ name: m.name, result: m.content })),
    }, opts);
  }
  out(answer);
  return out("No payment was signed or sent. Review and execute a proposal separately.");
}
