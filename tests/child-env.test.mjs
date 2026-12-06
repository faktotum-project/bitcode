import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv, shellEnvPolicy } from "../src/child-env.mjs";
import { runShell } from "../src/processes.mjs";

test("credentials are not inherited; ordinary variables and passthrough names are", () => {
  const env = childEnv({
    PATH: "/usr/bin", HOME: "/home/u", SSH_AUTH_SOCK: "/run/agent", LANG: "C.UTF-8", NODE_ENV: "test",
    ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", GITHUB_TOKEN: "c", AWS_SECRET_ACCESS_KEY: "d", DB_PASSWORD: "e",
    LND_MACAROON: "f", MY_LLM: "g", NPM_TOKEN: "h",
  }, { secretNames: ["MY_LLM", "OPENAI_API_KEY"], passthrough: ["NPM_TOKEN", "OPENAI_API_KEY"] });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "NODE_ENV", "NPM_TOKEN", "PATH", "SSH_AUTH_SOCK"]);
});

test("the policy removes every provider key, including custom key names", () => {
  const policy = shellEnvPolicy({ providers: { mine: { api: "openai", baseURL: "https://x.test/v1", keyEnv: "MY_LLM" } }, shell: { envPassthrough: ["NPM_TOKEN", 3] } });
  assert.ok(policy.secretNames.includes("MY_LLM"));
  assert.ok(policy.secretNames.includes("ANTHROPIC_API_KEY"));
  assert.deepEqual(policy.passthrough, ["NPM_TOKEN"]);
});

test("shell commands run without the parent's provider keys", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "bitcode-env-"));
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
  t.after(() => { if (previous === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = previous; rmSync(root, { recursive: true, force: true }); });
  const out = await runShell({ command: 'echo "key=[$ANTHROPIC_API_KEY] path=[${PATH:+set}]"' }, {}, { workspaceRoot: root, envPolicy: shellEnvPolicy({}) });
  assert.match(out, /key=\[\] path=\[set\]/);
});
