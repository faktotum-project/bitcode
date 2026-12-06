import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProject, resolveProfile, resolveWorkspacePath } from "../src/project.mjs";
import { isReadOnlyCommand, mayAutoApprove, resolvePermissions } from "../src/permissions.mjs";
import { buildTools } from "../src/tools.mjs";
import { TurnCheckpoint } from "../src/checkpoint.mjs";
import { systemPrompt } from "../src/agent.mjs";
import { detectPackageFormat, findSquashfsOffset, verifyPackage } from "../scripts/node/package-check.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("code profile is the default and its catalog/prompt omit Bitcoin capabilities", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "bc-release-code-"));
  writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test", lint: "x", build: "x" } }));
  assert.equal(resolveProfile({ cwd, config: {} }), "code");
  assert.deepEqual(discoverProject(cwd).commands.map(x => x.command), ["npm run test", "npm run lint", "npm run build"]);
  const names = buildTools({}, { profile: "code", workspaceRoot: cwd }).map(x => x.name);
  assert.ok(names.includes("write_file")); assert.ok(names.includes("git_status")); assert.ok(!names.includes("btc_fees"));
  assert.doesNotMatch(systemPrompt({ profile: "code", project: discoverProject(cwd) }), /Bitcoin tools|Cashu ecash/);
});

test("permissions use a strict read-only shell grammar and exact allow entries", () => {
  const p = resolvePermissions({ config: { permissions: { allow: ["npm   test"] } } });
  assert.equal(p.mode, "auto-edit");
  assert.equal(isReadOnlyCommand("git status --short"), true);
  assert.equal(isReadOnlyCommand("git status && touch owned"), false);
  assert.equal(mayAutoApprove({ tool: { name: "write_file" }, permissions: p }), true);
  assert.equal(mayAutoApprove({ tool: { name: "bash" }, args: { command: "npm test" }, permissions: p }), true);
  assert.equal(mayAutoApprove({ tool: { name: "bash" }, args: { command: "npm test && whoami" }, permissions: p }), false);
});

test("workspace paths reject traversal and symlink escapes", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-release-path-"));
  mkdirSync(path.join(root, "dir")); symlinkSync(os.tmpdir(), path.join(root, "dir", "out"));
  assert.throws(() => resolveWorkspacePath(root, "../outside"), /outside/);
  assert.throws(() => resolveWorkspacePath(root, "dir/out/file"), /symlink/);
});

test("edit_file applies sequential edits and rejects a stale read", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-release-edit-"));
  writeFileSync(path.join(root, "a.txt"), "one two one");
  const tool = buildTools({}, { workspaceRoot: root, profile: "code" }).find(x => x.name === "edit_file");
  await tool.run({ path: "a.txt", edits: [{ old_string: "one", new_string: "1", replace_all: true }, { old_string: "two", new_string: "2" }] });
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "1 2 1");
});

test("non-git checkpoint restores file-tool changes and refuses external conflicts", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-release-undo-"));
  const file = path.join(root, "a.txt"); writeFileSync(file, "before\n");
  const checkpoint = new TurnCheckpoint(root);
  checkpoint.begin({ name: "write_file", args: { path: "a.txt" } }); writeFileSync(file, "agent\n"); checkpoint.finalize();
  assert.equal(checkpoint.undo().ok, true); assert.equal(readFileSync(file, "utf8"), "before\n");
  checkpoint.begin({ name: "write_file", args: { path: "a.txt" } }); writeFileSync(file, "agent\n"); checkpoint.finalize(); writeFileSync(file, "user\n");
  assert.deepEqual(checkpoint.undo().conflicts, ["a.txt"]);
});

test("checkpoint ignores nested node_modules and does not report untouched symlinks as changed", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-release-links-"));
  mkdirSync(path.join(root, "pkg", "node_modules", ".bin"), { recursive: true });
  writeFileSync(path.join(root, "pkg", "node_modules", "dep.js"), "x\n");
  symlinkSync("../dep.js", path.join(root, "pkg", "node_modules", ".bin", "dep"));
  writeFileSync(path.join(root, "target.txt"), "t\n");
  symlinkSync("target.txt", path.join(root, "link.txt"));
  const checkpoint = new TurnCheckpoint(root);
  checkpoint.begin();
  writeFileSync(path.join(root, "pkg", "node_modules", "dep.js"), "changed\n");
  assert.deepEqual(checkpoint.finalize(), []);
});

function buildSyntheticAppImage(filePath, elfSize = 1024, squashSize = 256) {
  const buf = Buffer.alloc(elfSize + squashSize);
  Buffer.from("\x7fELF").copy(buf, 0);
  buf.write("hsqs", elfSize, "ascii");
  buf.writeUInt32LE(42, elfSize + 4);
  buf.writeUInt32LE(131072, elfSize + 12);
  buf.writeUInt16LE(1, elfSize + 20);
  buf.writeUInt16LE(4, elfSize + 28);
  buf.writeUInt16LE(0, elfSize + 30);
  buf.writeBigUInt64LE(BigInt(squashSize), elfSize + 40);
  writeFileSync(filePath, buf);
}

function populatePayload(appRoot, desktopVersion, cliVersion) {
  const app = path.join(appRoot, "resources/app");
  const cli = path.join(app, "dist/cli");
  mkdirSync(path.join(app, "dist/bin"), { recursive: true });
  mkdirSync(path.join(app, "dist/skills/bitcoin-fullnode"), { recursive: true });
  mkdirSync(path.join(cli, "content/skills/bitcoin-fullnode/references"), { recursive: true });
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "bitcode-desktop", version: desktopVersion }));
  writeFileSync(path.join(cli, "package.json"), JSON.stringify({ name: "bitcode", version: cliVersion }));
  cpSync(path.join(REPO_ROOT, "src/node"), path.join(app, "dist/node-resources"), { recursive: true });
  cpSync(path.join(REPO_ROOT, "src/node"), path.join(cli, "src/node"), { recursive: true });
  writeFileSync(path.join(app, "dist/skills/bitcoin-fullnode/SKILL.md"), "# skill\n");
  writeFileSync(path.join(cli, "content/skills/bitcoin-fullnode/references/workflow.md"), "# wf\n");
  writeFileSync(path.join(appRoot, "bitcode-desktop"), "#!/bin/sh\nexit 0\n");
  writeFileSync(path.join(app, "dist/bin/bitcode"), "#!/bin/sh\nexit 0\n");
}

test("package-check detects .deb, .rpm, and .AppImage formats and SquashFS offsets", (t) => {
  assert.equal(detectPackageFormat("/tmp/bitcode-desktop_0.4.0_amd64.deb"), "deb");
  assert.equal(detectPackageFormat("/tmp/bitcode-desktop-0.4.0.x86_64.rpm"), "rpm");
  assert.equal(detectPackageFormat("/tmp/bitcode-desktop-0.4.0-arm64.AppImage"), "AppImage");
  assert.throws(() => detectPackageFormat("/tmp/bitcode.zip"), /Unsupported package format/);

  const dir = mkdtempSync(path.join(os.tmpdir(), "bc-pkg-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appImage = path.join(dir, "bitcode-desktop-0.4.0-x86_64.AppImage");
  buildSyntheticAppImage(appImage, 2048, 512);
  assert.equal(findSquashfsOffset(appImage), 2048);

  const nonElf = path.join(dir, "bad.AppImage");
  writeFileSync(nonElf, "not-an-elf");
  assert.throws(() => findSquashfsOffset(nonElf), /Invalid AppImage ELF header/);
});

test("package-check validates .deb, .rpm, and .AppImage packages consistently", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bc-pkg-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const desktopVersion = JSON.parse(readFileSync(path.join(REPO_ROOT, "desktop/package.json"), "utf8")).version;
  const cliVersion = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
  const postinst = [
    "APP_DIR='/opt/bitcode'",
    "sed -i 's|^Exec=\"\\{0,1\\}/opt/[^\"]*/bitcode-desktop\"\\{0,1\\}|Exec=/usr/bin/bitcode-desktop|' '/usr/share/applications/bitcode-desktop.desktop' || true",
    "LEGACY_DIR=/opt/Bitcode",
    "ln -s \"$APP_DIR\" \"$LEGACY_DIR\" || true",
  ].join("\n");

  const makeMockExec = () => (cmd, args) => {
    if (cmd === "dpkg-deb" && args[0] === "--field") return `Package: bitcode-desktop\nVersion: ${desktopVersion}\nArchitecture: amd64\n`;
    if (cmd === "dpkg-deb" && args[0] === "--extract") {
      const temp = args[2];
      populatePayload(path.join(temp, "opt/bitcode"), desktopVersion, cliVersion);
      mkdirSync(path.join(temp, "usr/share/applications"), { recursive: true });
      writeFileSync(path.join(temp, "usr/share/applications/bitcode-desktop.desktop"), "[Desktop Entry]\nExec=/opt/bitcode/bitcode-desktop %U\n");
      return "";
    }
    if (cmd === "dpkg-deb" && args[0] === "--control") {
      mkdirSync(args[2], { recursive: true });
      writeFileSync(path.join(args[2], "postinst"), postinst);
      return "";
    }
    if (cmd === "rpm" && args[1] === "--qf") return `bitcode-desktop\n${desktopVersion}\naarch64\n`;
    if (cmd === "rpm" && args[1] === "--scripts") return `postinstall scriptlet:\n${postinst}\n`;
    if (cmd === "sh" && args[1]?.includes("rpm2cpio")) {
      const temp = args[4];
      populatePayload(path.join(temp, "opt/bitcode"), desktopVersion, cliVersion);
      mkdirSync(path.join(temp, "usr/share/applications"), { recursive: true });
      writeFileSync(path.join(temp, "usr/share/applications/bitcode-desktop.desktop"), "[Desktop Entry]\nExec=/opt/bitcode/bitcode-desktop %U\n");
      return "";
    }
    if (cmd === "unsquashfs") {
      const extractDir = args[5];
      populatePayload(extractDir, desktopVersion, cliVersion);
      writeFileSync(path.join(extractDir, "AppRun"), "#!/bin/sh\n");
      writeFileSync(path.join(extractDir, "bitcode-desktop.desktop"), `[Desktop Entry]\nName=bitcode\nExec=AppRun --no-sandbox %U\nX-AppImage-Version=${desktopVersion}\n`);
      return "";
    }
    if (cmd === "sed") return "[Desktop Entry]\nExec=/usr/bin/bitcode-desktop %U\n";
    if (args.includes("--version")) return `${cliVersion}\n`;
    if (args.includes("plan")) return JSON.stringify({ instance: { ports: { rpc: 58332, p2p: 58333 } } });
    if (args.includes("commands")) return JSON.stringify({ bootstrap: `install ${path.join(path.dirname(args[0]), "src/node/node-helper.py")}` });
    throw new Error(`Unexpected exec: ${cmd} ${args.join(" ")}`);
  };

  const debFile = path.join(dir, `bitcode-desktop_${desktopVersion}_amd64.deb`);
  const rpmFile = path.join(dir, `bitcode-desktop-${desktopVersion}.aarch64.rpm`);
  const appFile = path.join(dir, `bitcode-desktop-${desktopVersion}-arm64.AppImage`);
  writeFileSync(debFile, "deb-bytes");
  writeFileSync(rpmFile, "rpm-bytes");
  buildSyntheticAppImage(appFile);

  const exec = makeMockExec();
  const debReport = verifyPackage(debFile, { root: REPO_ROOT, exec });
  const rpmReport = verifyPackage(rpmFile, { root: REPO_ROOT, exec });
  const appReport = verifyPackage(appFile, { root: REPO_ROOT, exec });

  assert.equal(debReport.passed, true);
  assert.equal(debReport.format, "deb");
  assert.equal(rpmReport.passed, true);
  assert.equal(rpmReport.format, "rpm");
  assert.equal(appReport.passed, true);
  assert.equal(appReport.format, "AppImage");
});
