import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TurnCheckpoint, isExcludedCheckpointPath } from "../src/checkpoint.mjs";

function workspace(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-checkpoint-"));
  for (const [name, content] of files) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "number" ? Buffer.alloc(content, 97) : content);
  }
  return root;
}

test("workspaces beyond the file or byte budget run the turn without a snapshot", () => {
  for (const limits of [{ files: 2, bytes: 1e9 }, { files: 100, bytes: 10 }]) {
    const checkpoint = new TurnCheckpoint(workspace([["a.txt", 4], ["b.txt", 4], ["c.txt", 4]]), { limits });
    checkpoint.begin({ name: "bash" });
    assert.equal(checkpoint.oversized, true);
    assert.deepEqual(checkpoint.finalize(), []);
    assert.match(checkpoint.diff(), /too large for checkpoints/);
    assert.equal(checkpoint.undo().ok, false);
  }
});

test("a workspace within budget is still snapshotted", () => {
  const root = workspace([["a.txt", 4]]);
  const checkpoint = new TurnCheckpoint(root, { limits: { files: 10, bytes: 1000 } });
  checkpoint.begin({ name: "bash" });
  writeFileSync(path.join(root, "a.txt"), "changed\n");
  assert.equal(checkpoint.oversized, false);
  assert.deepEqual(checkpoint.finalize().map((f) => f.path), ["a.txt"]);
});

test("a turn's snapshot folder is removed when the next turn starts", () => {
  const root = workspace([["a.txt", 4]]);
  const checkpoint = new TurnCheckpoint(root);
  checkpoint.begin({ name: "bash" });
  const dir = checkpoint.dir;
  assert.ok(existsSync(dir));
  checkpoint.reset();
  assert.equal(existsSync(dir), false);
});

test("isExcludedCheckpointPath identifies .bitcode, secret dirs, finance files, and workspace BITCODE_HOME", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-cp-excl-"));
  const home = path.join(root, "custom-bitcode-home");
  const prev = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = prev;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(path.join(home, "finance"), { recursive: true });
  mkdirSync(path.join(root, ".bitcode"), { recursive: true });
  symlinkSync(home, path.join(root, "home-link"));

  for (const rel of [
    ".bitcode",
    ".bitcode/finance/state.json",
    ".bitcode/wallet.json",
    "nested/.bitcode/config.json",
    ".aws/credentials",
    ".ssh/id_rsa",
    ".gnupg/secring.gpg",
    "finance/state.json",
    "finance/audit.jsonl",
    "finance/lock",
    "sub/finance/state.json",
    "custom-bitcode-home/wallet.signet.json",
    "custom-bitcode-home/finance/state.json",
    "home-link/wallet.signet.json",
  ]) {
    assert.equal(isExcludedCheckpointPath(rel, root), true, `expected excluded: ${rel}`);
  }

  for (const rel of [".", "src/app.mjs", "src/finance/engine.mjs", "src/finance/store.mjs", "README.md"]) {
    assert.equal(isExcludedCheckpointPath(rel, root), false, `expected included: ${rel}`);
  }
});

test("TurnCheckpoint excludes .bitcode, secret dirs, and workspace BITCODE_HOME from snapshots and /undo", (t) => {
  const root = workspace([
    ["src/app.mjs", "export const v = 1;\n"],
    [".bitcode/finance/state.json", '{"policyVersion":1,"proposals":[]}\n'],
    [".bitcode/wallet.json", '{"mnemonic":"keep-wallet"}\n'],
    ["finance/state.json", '{"policyVersion":1,"spent":0}\n'],
    ["finance/audit.jsonl", '{"type":"init"}\n'],
    ["finance/lock", "lock-v1\n"],
    [".ssh/id_rsa", "ssh-key-v1\n"],
    [".aws/credentials", "aws-v1\n"],
    [".gnupg/secring.gpg", "gpg-v1\n"],
    ["bh/wallet.signet.json", '{"mnemonic":"bh-wallet"}\n'],
    ["bh/finance/state.json", '{"policyVersion":1,"proposals":[]}\n'],
    ["bh/finance/audit.jsonl", '{"type":"bh-init"}\n'],
    ["bh/finance/lock", "bh-lock\n"],
  ]);
  const prev = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(root, "bh");
  t.after(() => {
    if (prev === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = prev;
    rmSync(root, { recursive: true, force: true });
  });

  const checkpoint = new TurnCheckpoint(root);
  checkpoint.begin({ name: "write_file", args: { path: "src/app.mjs" } });
  // Attempting to register or capture excluded paths must be ignored.
  for (const bad of [".bitcode/finance/state.json", ".bitcode/wallet.json", "finance/state.json", "bh/wallet.signet.json", "bh/finance/state.json"]) {
    checkpoint.recordProtected({ name: "write_file", args: { path: bad } });
    checkpoint.capture(bad);
  }

  writeFileSync(path.join(root, "src/app.mjs"), "export const v = 2;\n");
  writeFileSync(path.join(root, ".bitcode/finance/state.json"), '{"policyVersion":2,"proposals":[{"id":"p1"}]}\n');
  writeFileSync(path.join(root, ".bitcode/wallet.json"), '{"mnemonic":"updated-wallet"}\n');
  writeFileSync(path.join(root, "finance/state.json"), '{"policyVersion":2,"spent":5000}\n');
  writeFileSync(path.join(root, "finance/audit.jsonl"), '{"type":"init"}\n{"type":"executed"}\n');
  writeFileSync(path.join(root, "finance/lock"), "lock-v2\n");
  writeFileSync(path.join(root, ".ssh/id_rsa"), "ssh-key-v2\n");
  writeFileSync(path.join(root, "bh/wallet.signet.json"), '{"mnemonic":"bh-wallet-v2"}\n');
  writeFileSync(path.join(root, "bh/finance/state.json"), '{"policyVersion":2,"proposals":[{"id":"p2"}]}\n');
  writeFileSync(path.join(root, "bh/finance/audit.jsonl"), '{"type":"bh-exec"}\n');
  writeFileSync(path.join(root, "bh/finance/lock"), "bh-lock-2\n");

  const summary = checkpoint.finalize();
  assert.deepEqual(summary.map(x => x.path), ["src/app.mjs"]);
  assert.doesNotMatch(checkpoint.diff(), /\.bitcode|wallet|finance\/state|bh\//);

  const undone = checkpoint.undo();
  assert.deepEqual(undone, { ok: true, files: ["src/app.mjs"] });
  assert.equal(readFileSync(path.join(root, "src/app.mjs"), "utf8"), "export const v = 1;\n");

  // Financial, wallet, secret, and BITCODE_HOME files remain completely untouched.
  assert.equal(readFileSync(path.join(root, ".bitcode/finance/state.json"), "utf8"), '{"policyVersion":2,"proposals":[{"id":"p1"}]}\n');
  assert.equal(readFileSync(path.join(root, ".bitcode/wallet.json"), "utf8"), '{"mnemonic":"updated-wallet"}\n');
  assert.equal(readFileSync(path.join(root, "finance/state.json"), "utf8"), '{"policyVersion":2,"spent":5000}\n');
  assert.equal(readFileSync(path.join(root, "finance/audit.jsonl"), "utf8"), '{"type":"init"}\n{"type":"executed"}\n');
  assert.equal(readFileSync(path.join(root, "finance/lock"), "utf8"), "lock-v2\n");
  assert.equal(readFileSync(path.join(root, ".ssh/id_rsa"), "utf8"), "ssh-key-v2\n");
  assert.equal(readFileSync(path.join(root, "bh/wallet.signet.json"), "utf8"), '{"mnemonic":"bh-wallet-v2"}\n');
  assert.equal(readFileSync(path.join(root, "bh/finance/state.json"), "utf8"), '{"policyVersion":2,"proposals":[{"id":"p2"}]}\n');
  assert.equal(readFileSync(path.join(root, "bh/finance/audit.jsonl"), "utf8"), '{"type":"bh-exec"}\n');
  assert.equal(readFileSync(path.join(root, "bh/finance/lock"), "utf8"), "bh-lock-2\n");
});

test("git TurnCheckpoint /undo reverts source files while leaving financial state and BITCODE_HOME untouched", (t) => {
  const root = workspace([
    ["src/app.mjs", "export const v = 1;\n"],
    [".bitcode/finance/state.json", '{"spent":100}\n'],
    [".bitcode/wallet.json", '{"seed":"orig"}\n'],
    ["bh/finance/state.json", '{"spent":200}\n'],
  ]);
  const prev = process.env.BITCODE_HOME;
  process.env.BITCODE_HOME = path.join(root, "bh");
  t.after(() => {
    if (prev === undefined) delete process.env.BITCODE_HOME; else process.env.BITCODE_HOME = prev;
    rmSync(root, { recursive: true, force: true });
  });

  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  execFileSync("git", ["-C", root, "init", "-q"], { env });
  execFileSync("git", ["-C", root, "add", "src/app.mjs"], { env });
  execFileSync("git", ["-C", root, "commit", "-qm", "init"], { env });

  const checkpoint = new TurnCheckpoint(root);
  checkpoint.begin({ name: "bash" });
  writeFileSync(path.join(root, "src/app.mjs"), "export const v = 2;\n");
  writeFileSync(path.join(root, ".bitcode/finance/state.json"), '{"spent":900}\n');
  writeFileSync(path.join(root, ".bitcode/wallet.json"), '{"seed":"new"}\n');
  writeFileSync(path.join(root, "bh/finance/state.json"), '{"spent":999}\n');

  assert.deepEqual(checkpoint.finalize().map(x => x.path), ["src/app.mjs"]);
  assert.deepEqual(checkpoint.undo(), { ok: true, files: ["src/app.mjs"] });
  assert.equal(readFileSync(path.join(root, "src/app.mjs"), "utf8"), "export const v = 1;\n");
  assert.equal(readFileSync(path.join(root, ".bitcode/finance/state.json"), "utf8"), '{"spent":900}\n');
  assert.equal(readFileSync(path.join(root, ".bitcode/wallet.json"), "utf8"), '{"seed":"new"}\n');
  assert.equal(readFileSync(path.join(root, "bh/finance/state.json"), "utf8"), '{"spent":999}\n');
});
