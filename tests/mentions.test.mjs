import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { expandMentions, expandMentionsWithMedia } from "../src/mentions.mjs";

function makeWorkspace(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), "bc-mentions-"));
  const workspace = path.join(base, "workspace");
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, workspace };
}

test("mentions block path traversal outside workspace", (t) => {
  const { base, workspace } = makeWorkspace(t);
  writeFileSync(path.join(base, "outside.txt"), "OUTSIDE_SECRET_DATA\n");
  writeFileSync(path.join(base, "outside.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  writeFileSync(path.join(workspace, "inside.txt"), "INSIDE_OK\n");

  const textOut = expandMentions("check @../outside.txt and @/etc/passwd and @inside.txt", workspace);
  assert.doesNotMatch(textOut, /OUTSIDE_SECRET_DATA/);
  assert.doesNotMatch(textOut, /root:/);
  assert.match(textOut, /--- @inside\.txt ---\nINSIDE_OK/);

  const mediaOut = expandMentionsWithMedia("see @../outside.txt @../outside.png @inside.txt", workspace);
  assert.doesNotMatch(mediaOut.text, /OUTSIDE_SECRET_DATA/);
  assert.equal(mediaOut.images.length, 0);
  assert.match(mediaOut.text, /--- @inside\.txt ---\nINSIDE_OK/);
});

test("mentions block symlink escapes outside workspace and into denied paths", (t) => {
  const { base, workspace } = makeWorkspace(t);
  writeFileSync(path.join(base, "outside.txt"), "ESCAPED_VIA_SYMLINK\n");
  writeFileSync(path.join(base, "outside.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  mkdirSync(path.join(workspace, ".ssh"), { recursive: true });
  writeFileSync(path.join(workspace, ".ssh", "id_rsa"), "PRIVATE_SSH_KEY\n");

  symlinkSync(path.join(base, "outside.txt"), path.join(workspace, "link-out.txt"));
  symlinkSync(path.join(base, "outside.png"), path.join(workspace, "link-out.png"));
  symlinkSync(path.join(workspace, ".ssh", "id_rsa"), path.join(workspace, "alias-key.txt"));

  const out = expandMentionsWithMedia("read @link-out.txt @link-out.png @alias-key.txt", workspace);
  assert.doesNotMatch(out.text, /ESCAPED_VIA_SYMLINK/);
  assert.doesNotMatch(out.text, /PRIVATE_SSH_KEY/);
  assert.equal(out.images.length, 0);
});

test("mentions skip denied secret directories and .env files while allowing normal workspace files", (t) => {
  const { workspace } = makeWorkspace(t);
  for (const [rel, body] of [
    [".bitcode/wallet.json", '{"mnemonic":"secret seed"}'],
    [".ssh/id_rsa", "SSH_SECRET"],
    [".aws/credentials", "AWS_SECRET"],
    [".gnupg/secring.gpg", "GPG_SECRET"],
    [".env", "API_KEY=supersecret"],
    [".env.local", "LOCAL_SECRET=123"],
    ["nested/.env", "NESTED_SECRET=456"],
    ["nested/.bitcode/state.json", "STATE_SECRET"],
    ["src/app.mjs", "export const ok = true;\n"],
    [".env.example", "API_KEY=replace_me\n"],
  ]) {
    const file = path.join(workspace, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(path.join(workspace, "ui.png"), pngBytes);

  const out = expandMentionsWithMedia(
    "inspect @.bitcode/wallet.json @.ssh/id_rsa @.aws/credentials @.gnupg/secring.gpg @.env @.env.local @nested/.env @nested/.bitcode/state.json @.env.example @src/app.mjs @ui.png",
    workspace,
  );
  for (const forbidden of ["secret seed", "SSH_SECRET", "AWS_SECRET", "GPG_SECRET", "supersecret", "LOCAL_SECRET", "NESTED_SECRET", "STATE_SECRET"]) {
    assert.doesNotMatch(out.text, new RegExp(forbidden));
  }
  assert.match(out.text, /--- @src\/app\.mjs ---\nexport const ok = true;/);
  assert.match(out.text, /--- @\.env\.example ---\nAPI_KEY=replace_me/);
  assert.equal(out.images.length, 1);
  assert.equal(out.images[0].relPath, "ui.png");
});
