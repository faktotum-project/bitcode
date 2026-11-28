// @ts-check
// Environment for commands the agent runs. Credentials the parent process
// holds (provider API keys, tokens, passwords) are not inherited, so a shell
// command cannot read or send them. Names listed in shell.envPassthrough are
// kept on purpose; provider keys are removed even when listed there.

import { allProviders } from "./config.mjs";

const SECRET_NAME = /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PRIVATE_?KEY|MACAROON|MNEMONIC|SEED)(?:_|$)/i;

/** @param {any} config */
export function shellEnvPolicy(config = {}) {
  const providerKeys = Object.values(allProviders(config)).map(p => p?.keyEnv).filter(name => typeof name === "string" && name);
  const passthrough = Array.isArray(config.shell?.envPassthrough) ? config.shell.envPassthrough.filter(name => typeof name === "string") : [];
  return { secretNames: providerKeys, passthrough };
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ secretNames?: string[], passthrough?: string[] }} [policy]
 */
export function childEnv(env = process.env, { secretNames = [], passthrough = [] } = {}) {
  const always = new Set(secretNames);
  const keep = new Set(passthrough);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || always.has(name)) continue;
    if (SECRET_NAME.test(name) && !keep.has(name)) continue;
    out[name] = value;
  }
  return out;
}
