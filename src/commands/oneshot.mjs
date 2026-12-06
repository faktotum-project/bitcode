import { TurnCheckpoint } from "../checkpoint.mjs";
import { expandCommand, loadCommands } from "../commands.mjs";
import { buildUserContent, expandMentionsWithMedia } from "../mentions.mjs";
import { modelCapabilities } from "../model-catalog.mjs";
import { mayAutoApprove } from "../permissions.mjs";
import { latestSession, loadSession, newSessionId, saveSession } from "../session.mjs";
import { requiresPaymentApproval } from "../tool-effects.mjs";
import { banner, buildHooks, out, printData, runWithInterrupt } from "./runtime.mjs";

export async function oneShot({ target, system, tools, network, prompt, limits, fallbacks, opts, permissions, root, profile, project }) {
  if (!opts.json) { await banner(target.spec, network, { animate: false }); out(""); }
  const cwd = process.cwd();
  let session = { id: newSessionId(), messages: [] };
  if (opts.resume) {
    const found = opts.resume === "latest" ? latestSession(cwd) : { id: opts.resume };
    if (!found) throw new Error("no saved session to resume");
    session = loadSession(cwd, found.id);
    if (session.network && session.network !== network) throw new Error("saved session uses a different Bitcoin network");
  }
  const commands = loadCommands();
  if (prompt.startsWith("/")) {
    const [name, ...args] = prompt.slice(1).split(/\s+/);
    const command = commands.find((c) => c.name === name);
    if (command) prompt = expandCommand(command, args.join(" "));
  }
  const messages = session.messages;
  const { text: userText, images: userImages } = expandMentionsWithMedia(prompt, cwd);
  if (userImages.length) {
    const caps = modelCapabilities(target?.providerName, target?.model, { provider: target?.provider });
    if (!caps.images) throw new Error(`model ${target?.spec || target?.model || "active"} does not support image input`);
  }
  messages.push({ role: "user", content: buildUserContent(userText, userImages) });
  const events = [];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  const checkpoint = new TurnCheckpoint(root);
  const persist = () => { if (!opts.noSession) saveSession(cwd, { ...session, messages, model: target.spec, network }); };
  const hooks = opts.json
    ? { onToolEnd: (tc, result) => events.push({ name: tc.name, result }) }
    : buildHooks({ checkpoint });
  // One-shot mode has no approval UI: it may prepare payment proposals but
  // never approves a tool that moves value.
  hooks.approve = (tc, tool) => (requiresPaymentApproval(tool)
    ? false
    : opts.permission ? mayAutoApprove({ tool, args: tc.args, permissions }) : true);
  // One-shot sessions do not expose /undo; avoid a potentially expensive
  // workspace snapshot before short-lived CI-style commands.
  hooks.onCheckpoint = persist;
  hooks.onUsage = (u) => {
    usage.input_tokens += u.input_tokens || 0;
    usage.output_tokens += u.output_tokens || 0;
    usage.cache_read_tokens += u.cache_read_tokens || 0;
    usage.cache_write_tokens += u.cache_write_tokens || 0;
  };
  try {
    const answer = await runWithInterrupt({ target, system, messages, tools, hooks, limits, fallbacks, readOnly: opts.readOnly });
    const summary = checkpoint.finalize();
    // Some platforms deliver Ctrl+C to the shell process before Node's signal
    // handler. Treat that terminal process result as cancellation too.
    if (events.some((event) => /(?:cancelled|SIGINT)/i.test(String(event.result)))) throw new Error("cancelled by user");
    const stopped = answer?.startsWith("[stopped:");
    if (stopped && events.some((event) => String(event.result).startsWith("ERROR:"))) {
      throw new Error(events.find((event) => String(event.result).startsWith("ERROR:")).result.slice(7));
    }
    if (stopped) process.exitCode = 2;
    if (opts.json) {
      printData({
        answer,
        status: stopped ? "incomplete" : "completed",
        session_id: opts.noSession ? null : session.id,
        model: target.spec,
        profile,
        project: { root: project.root, commands: project.commands },
        summary: { files: summary },
        usage,
        events,
      }, opts);
    }
  } catch (err) {
    process.exitCode = 1;
    if (opts.json) printData({ status: "error", error: err.message, session_id: opts.noSession ? null : session.id, usage, events }, opts);
    else throw err;
  } finally {
    checkpoint.finalize();
    persist();
  }
}
