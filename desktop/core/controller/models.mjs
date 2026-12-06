import { loadConfig, saveConfig, resolveModel, allProviders } from '../../../src/config.mjs';
import { localInventory, KNOWN_RUNTIMES, bestLocalModel, runtimeProvider } from '../../../src/local-inventory.mjs';
import { createMemoryProbe } from '../../../src/local-memory.mjs';
import { isLocalProvider, isLoopbackProvider, describeLocalModel, localSetupHint } from '../../../src/local-models.mjs';
import { providerModels } from '../../../src/model-catalog.mjs';
import { findSat } from '../../../src/sats.mjs';
import { loadSkills, readSkillResource } from '../../../src/context.mjs';
import { MCP_CATALOG } from '../catalog.mjs';
import { atomicJSON, fail } from '../primitives.mjs';
import { runError } from '../run-errors.mjs';
import { SATS } from './constants.mjs';

const CLOUD_TTL = 10 * 60_000;

/** Create the model routing, settings, library, MCP catalog, transcription, and remote-advice controller area. */
export function createModels(ctx) {
  const {
    agents, settings, secrets, redactor, config, configOverride, callModelImpl, inventoryHome,
    modelsFetch, transcribeFetch, local, queue, files, emit, sessionEvent, now, project, sats,
  } = ctx;

  let autoLocal = null;
  const cloudCache = new Map();

  // ---- model routing (§8): workers never hold provider credentials ----
  const resolveTarget = spec => {
    const t = resolveModel({ cliModel: spec || undefined, config: config() });
    const key = secrets.get(t.providerName);
    if (key) { t.apiKey = key; redactor.add(key); }
    if (t.apiKey) redactor.add(t.apiKey);
    return { ...t, locality: isLoopbackProvider(t.provider) ? 'local' : 'cloud' };
  };

  // Default: explicit desktop setting, then the CLI config/env, then the best
  // local model this machine is serving and can hold in memory.
  const defaultSpec = () => settings.model || config().model || process.env.BITCODE_MODEL || autoLocal || undefined;
  function pickAutoLocal(inv) { autoLocal = bestLocalModel(inv, config()); }
  const refreshAutoLocal = () => localInventory(config(), { timeoutMs: 1500, home: inventoryHome }).then(pickAutoLocal).catch(() => {});

  async function cloudModels(name, provider, apiKey, hasKey, refresh) {
    const cacheKey = `${name}|${hasKey}`, hit = cloudCache.get(cacheKey);
    if (hit && !refresh && now() - hit.at < CLOUD_TTL) return hit.listing;
    const listing = await providerModels(name, provider, { apiKey: apiKey || undefined, timeoutMs: 5000, fetchImpl: modelsFetch });
    if (listing.live) cloudCache.set(cacheKey, { at: now(), listing });
    return listing;
  }

  const describeModel = spec => {
    try { const t = resolveTarget(spec); return { spec: t.spec, locality: t.locality }; }
    catch (e) { return { spec: spec || null, locality: 'unknown', error: e.message }; }
  };

  // One text-only model call on the chat's own model, outside any run (rename, compaction).
  const askModel = async (s, system, content) => {
    const target = resolveTarget(s?.model || defaultSpec());
    if (settings.localOnly && target.locality !== 'local') throw fail('LOCAL_ONLY', 'Local-only mode rejects cloud models');
    const call = () => callModelImpl({ provider: target.provider, model: target.model, apiKey: target.apiKey, system, messages: [{ role: 'user', content }], tools: [] });
    const res = target.locality === 'local' ? await local.use(call) : await call();
    if (!res?.text?.trim() || res.toolCalls?.length) throw fail('MODEL_EMPTY', 'The model did not return text');
    return res.text.trim();
  };

  async function modelRequest(r, { agent, system, messages, tools }) {
    const spec = SATS.includes(agent) && r.config.satModels[agent] ? r.config.satModels[agent] : r.config.model;
    const target = resolveTarget(spec);
    // Memory of the local model's own process, reported to the UI while the run is active (never for cloud models).
    if (target.locality === 'local' && !r.probe) {
      r.probe = createMemoryProbe(
        { providerName: target.providerName, baseURL: target.provider.baseURL, model: target.model },
        { onValue: memory => emit('metrics', { runId: r.runId, sessionId: r.sessionId, memory }) },
      );
    }
    if (target.locality === 'cloud' && r.config.locality === 'local') {
      if (r.config.localOnly) throw fail('LOCAL_ONLY', 'This session is local-only');
      if (!r.egress.has(target.spec)) {
        const ok = await ctx.ask(r, 'egress', {
          fromLocality: 'local', provider: target.providerName, model: target.spec,
          agentId: agent, reason: 'delegation sends project context to a cloud provider',
        });
        if (!ok) throw fail('POLICY_DENIED', 'Cloud delegation denied');
        r.egress.add(target.spec);
      }
    }
    const call = () => callModelImpl({
      provider: target.provider, model: target.model, apiKey: target.apiKey, system, messages, tools, signal: r.aborter.signal,
      onDelta: text => sessionEvent(r.sessionId, 'message.delta', { runId: r.runId, agentId: agent, text: redactor.text(text) }),
      onReasoning: text => sessionEvent(r.sessionId, 'reasoning.delta', { runId: r.runId, agentId: agent, text: redactor.text(text) }),
    });
    let res;
    try {
      res = target.locality === 'local' ? await local.use(call, r.aborter.signal) : await call();
      r.lastModelError = null;
    } catch (e) {
      let endpoint;
      try { const url = new URL(target.provider.baseURL); endpoint = url.origin + url.pathname; } catch {}
      r.lastModelError = { ...runError(e), errorModel: target.spec, errorEndpoint: endpoint };
      throw e;
    }
    const u = res.usage || {};
    r.usage.inputTokens += Number(u.input_tokens) || 0; r.usage.outputTokens += Number(u.output_tokens) || 0;
    r.usage.cacheReadTokens += Number(u.cache_read_tokens) || 0; r.usage.cacheWriteTokens += Number(u.cache_write_tokens) || 0;
    emit('run', ctx.publicRun(r));
    return { text: res.text, toolCalls: res.toolCalls || [], usage: res.usage, providerState: res.providerState };
  }

  const methods = {
    'settings.get': () => settings,
    'settings.set': ({ key, value }) => {
      const checks = {
        lang: v => ['it', 'en'].includes(v), theme: v => ['light', 'dark', 'system'].includes(v),
        maxActive: v => Number.isInteger(v) && v >= 1 && v <= 8, maxLocal: v => Number.isInteger(v) && v >= 1 && v <= 4,
        model: v => v === null || typeof v === 'string', localOnly: v => typeof v === 'boolean',
        satModels: v => v && typeof v === 'object' && Object.keys(v).every(k => SATS.includes(k)),
        notifyRuns: v => typeof v === 'boolean', notifyApprovals: v => typeof v === 'boolean',
        remoteMode: v => ['off', 'ssh', 'lan'].includes(v),
        transcriptionModel: v => v === null || (typeof v === 'string' && /^[\w.-]+\/[\w.:/-]+$/.test(v)),
        snippets: v => Array.isArray(v) && v.length <= 100 && v.every(x => x && /^[\w-]{1,40}$/.test(x.name) && typeof x.text === 'string' && x.text.length <= 20_000),
      };
      if (!checks[key]?.(value)) throw fail('INVALID_PARAMS', `Invalid setting ${key}`);
      settings[key] = value; atomicJSON(files.settings, settings);
      if (key === 'maxActive') { queue.limit = value; queue.pump(); }
      if (key === 'maxLocal') { local.limit = value; local.pump(); }
      return settings;
    },
    'models.list': () => Object.entries(allProviders(config())).map(([name, p]) => ({
      name, defaultModel: p.defaultModel || null, locality: isLoopbackProvider(p) ? 'local' : 'cloud',
      hasKey: !!(secrets.get(name) || (p.keyEnv && process.env[p.keyEnv]) || p.apiKey) || isLocalProvider(p),
    })),
    'model.describe': ({ spec }) => describeModel(spec),
    'models.available': async ({ refresh = false } = {}) => {
      const cfg = config(), providers = allProviders(cfg);
      // Each cloud provider lists the models it really serves (OpenRouter even without a key); the listing is cached.
      const cloud = await Promise.all(Object.entries(providers).filter(([, p]) => !isLocalProvider(p)).map(async ([name, p]) => {
        const key = secrets.get(name), hasKey = !!(key || (p.keyEnv && process.env[p.keyEnv]) || p.apiKey);
        const listing = settings.localOnly ? { models: [] } : await cloudModels(name, p, key, hasKey, refresh);
        return {
          provider: name, spec: p.defaultModel ? `${name}/${p.defaultModel}` : null, model: p.defaultModel || null, hasKey, error: listing.error || null,
          models: listing.models.map(m => ({ spec: `${name}/${m.id}`, model: m.id, detail: m.hint || '' })),
        };
      }));
      const inv = await localInventory(cfg, { timeoutMs: 1500, home: inventoryHome }); pickAutoLocal(inv);
      const localList = inv.servers.map(sv => ({
        provider: sv.name, label: sv.label, baseURL: sv.baseURL, configured: sv.configured, running: sv.running,
        hint: sv.models.length ? null : localSetupHint(sv.name, sv.running),
        models: sv.models.map(m => ({ spec: m.spec, model: m.id, detail: describeLocalModel(m), size: m.size || 0, fit: m.fit })),
      }));
      return { local: localList, idle: inv.idle, machine: inv.machine, cloud, current: describeModel(defaultSpec()).spec, auto: !settings.model && !config().model && !process.env.BITCODE_MODEL, localOnly: settings.localOnly };
    },
    'models.addLocalProvider': ({ name, baseURL }) => {
      const known = KNOWN_RUNTIMES.find(r => r.name === name && r.baseURL === baseURL);
      if (!known) throw fail('INVALID_PARAMS', 'Unknown local runtime');
      const entry = runtimeProvider(name);
      if (configOverride) { configOverride.providers = { ...configOverride.providers, [name]: entry }; return entry; }
      const cfg = loadConfig(); cfg.providers = { ...(cfg.providers || {}), [name]: entry }; saveConfig(cfg); return entry;
    },
    // Read-only inventory for Settings → Library; editing stays in the Markdown/JSON files the CLI shares.
    // Skill text for `$name` in a message: the sandboxed worker cannot read ~/.bitcode, so the instructions travel in the prompt.
    'skill.read': ({ projectId, name, resource }) => {
      const skill = loadSkills(project(projectId).root).find(x => x.name === name); if (!skill) throw fail('NOT_FOUND', 'Unknown skill');
      return { name: skill.name, text: readSkillResource(skill, resource) };
    },
    'library.list': ({ projectId } = {}) => {
      const root = projectId ? project(projectId).root : undefined, cfg = config();
      return {
        agents: agents.map(a => ({ name: a.name, description: a.description || '', source: a.source || 'bundled' })),
        skills: root ? loadSkills(root).map(({ name, description, file }) => ({ name, description, file })) : [],
        mcp: Object.entries(cfg.mcp || {}).map(([name, spec]) => ({ name, command: spec.command || spec.url || '', enabled: spec.enabled !== false })),
      };
    },
    'mcp.catalog': () => { const cfg = config(); return MCP_CATALOG.map(x => ({ ...x, installed: !!cfg.mcp?.[x.id] })); },
    // Adds or removes one entry in the shared config; other servers and settings stay untouched.
    'mcp.add': ({ id }) => {
      const item = MCP_CATALOG.find(x => x.id === id); if (!item) throw fail('NOT_FOUND');
      const cfg = loadConfig(); if (cfg.mcp?.[id]) return { installed: true };
      saveConfig({ ...cfg, mcp: { ...(cfg.mcp || {}), [id]: structuredClone(item.config) } }); return { installed: true };
    },
    'mcp.remove': ({ id }) => {
      if (!MCP_CATALOG.some(x => x.id === id)) throw fail('NOT_FOUND');
      const cfg = loadConfig(); if (!cfg.mcp?.[id]) return { installed: false };
      const { [id]: _, ...rest } = cfg.mcp; saveConfig({ ...cfg, mcp: rest }); return { installed: false };
    },
    // Dictation: the recorded clip goes to the transcription model chosen in Settings (OpenAI-compatible /audio/transcriptions), never to a default service.
    'audio.transcribe': async ({ audio, mime = 'audio/webm', lang }) => {
      if (!settings.transcriptionModel) throw fail('NOT_CONFIGURED', 'Choose a transcription model in Settings');
      if (typeof audio !== 'string' || !audio || !/^audio\/[\w.+-]+(;.*)?$/.test(mime)) throw fail('INVALID_PARAMS');
      const target = resolveTarget(settings.transcriptionModel);
      if (settings.localOnly && target.locality !== 'local') throw fail('LOCAL_ONLY', 'Local-only mode rejects cloud transcription');
      if (target.provider.api !== 'openai' || !target.provider.baseURL) throw fail('INVALID_PARAMS', 'The transcription provider must be OpenAI-compatible');
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(audio, 'base64')], { type: mime.split(';')[0] }), 'dictation.webm');
      form.append('model', target.model); if (lang === 'it' || lang === 'en') form.append('language', lang);
      const res = await transcribeFetch(`${target.provider.baseURL.replace(/\/$/, '')}/audio/transcriptions`, {
        method: 'POST', body: form, headers: target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}, signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw fail('NETWORK', `Transcription HTTP ${res.status}`);
      const body = await res.json(); return { text: String(body.text || '').trim().slice(0, 20_000), model: target.spec, locality: target.locality };
    },
    // Remote mode advice from the Hash Sat (security). Hash only recommends from the facts it is given; the human applies the choice.
    'remote.advice': async ({ facts }) => {
      const hashSat = findSat('hash', sats), spec = settings.satModels?.hash || null;
      const safeFacts = JSON.stringify(facts && typeof facts === 'object' ? facts : {}).slice(0, 4000);
      const text = await askModel(
        spec ? { model: spec } : null,
        `${hashSat.body}\n\nTask: recommend how bitcode Desktop should be reachable from other devices. Options: "off" (local only), "ssh" (no server; the user's SSH server and the bitcode CLI), "lan" (a password-protected HTTPS server on the local network, approvals stay on the desktop). Weigh the facts, prefer the least exposure that meets the need, and reply with JSON only: {"mode":"off|ssh|lan","reasons":["..."],"risks":["..."]}. Write reasons and risks in ${facts?.lang === 'en' ? 'English' : 'Italian'}.`,
        safeFacts,
      );
      const m = /\{[\s\S]*\}/.exec(text); let out = null; try { out = m && JSON.parse(m[0]); } catch { out = null; }
      if (!out || !['off', 'ssh', 'lan'].includes(out.mode)) throw fail('MODEL_EMPTY', 'Hash did not return a valid recommendation');
      return { mode: out.mode, reasons: (out.reasons || []).map(String).slice(0, 6), risks: (out.risks || []).map(String).slice(0, 6), model: describeModel(spec || defaultSpec()).spec };
    },
  };

  return { askModel, resolveTarget, pickAutoLocal, refreshAutoLocal, describeModel, defaultSpec, modelRequest, methods };
}
