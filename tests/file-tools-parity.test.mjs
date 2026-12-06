import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fileTools from "../src/file-tools.mjs";
import * as cliTools from "../src/tools.mjs";
import { workspacePath, hash } from "../desktop/core/primitives.mjs";

const { createFileTools, applyEdits } = fileTools;
const DENIED = /(^|\/)(\.bitcode|\.aws|\.ssh|\.gnupg)(\/|:|$)/;

function makeFixture(mode) {
  const outer = mkdtempSync(path.join(os.tmpdir(), `bc-parity-${mode}-`));
  const root = path.join(outer, "workspace");
  const outside = path.join(outer, "outside.txt");
  const outsideDir = path.join(outer, "outside-dir");
  mkdirSync(path.join(root, "src", "sub"), { recursive: true });
  mkdirSync(path.join(root, "empty-dir"), { recursive: true });
  mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(path.join(root, ".ssh"), { recursive: true });
  mkdirSync(path.join(root, ".aws"), { recursive: true });
  mkdirSync(path.join(root, ".bitcode"), { recursive: true });
  mkdirSync(path.join(root, ".gnupg"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(outside, "OUTSIDE_SECRET\n");
  writeFileSync(path.join(outsideDir, "secret.txt"), "SYMLINK_SECRET\n");
  symlinkSync(outsideDir, path.join(root, "escape"));

  writeFileSync(path.join(root, "README.md"), "# title\nTODO line two\nline three\n");
  writeFileSync(path.join(root, "src", "a.mjs"), "export const needle = 1;\nexport const other = 2;\n");
  writeFileSync(path.join(root, "src", "sub", "b.mjs"), "// TODO: nested needle\nconst z = 3;\n");
  writeFileSync(path.join(root, "src", "abcbar.mjs"), "// boundary check\n");
  writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
  writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "needle in vendor\n");
  writeFileSync(path.join(root, ".git", "config"), "needle in git\n");
  writeFileSync(path.join(root, ".ssh", "id"), "needle ssh_only_token\n");
  writeFileSync(path.join(root, ".aws", "credentials"), "needle aws_secret\n");
  writeFileSync(path.join(root, ".bitcode", "state.json"), '{"needle":"bitcode"}\n');
  writeFileSync(path.join(root, ".gnupg", "secring"), "needle gpg\n");

  const leaseEvents = [];
  let tools;
  if (mode === "cli") {
    tools = createFileTools({ root, readHashes: new Map() });
  } else {
    let seq = 0;
    const read = relative => {
      const file = workspacePath(root, relative);
      if (statSync(file).size > 1024 * 1024) throw new Error("File exceeds 1 MiB");
      return readFileSync(file, "utf8");
    };
    const version = relative => {
      const p = workspacePath(root, relative);
      return existsSync(p) ? hash(read(relative)) : null;
    };
    const write = (relative, content) => {
      const f = workspacePath(root, relative, { write: true });
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, content);
    };
    const gate = async (subject, fn) => {
      const leaseId = `lease-${++seq}`;
      leaseEvents.push({ type: "acquire", leaseId, subject });
      try {
        return await fn();
      } finally {
        leaseEvents.push({ type: "release", leaseId });
      }
    };
    tools = createFileTools({
      root,
      resolvePath: (r, p, o) => workspacePath(r, p, o),
      filterSearchOutput: out => String(out).split("\n").filter(line => !DENIED.test(line)).join("\n"),
      writeFile: args => gate(
        { tool: "write_file", args: { path: args.path, content: args.content ?? "" }, baseVersion: version(args.path) },
        () => { write(args.path, args.content ?? ""); return `wrote ${args.path}`; },
      ),
      editFile: args => {
        const original = read(args.path);
        const next = applyEdits(original, args.edits || [{ old_string: args.old_string, new_string: args.new_string }], args.path);
        return gate(
          { tool: "edit_file", args: { path: args.path, content: next }, baseVersion: hash(original) },
          () => { write(args.path, next); return `edited ${args.path}`; },
        );
      },
    });
  }

  const tool = name => tools.find(t => t.name === name);
  return { root, outer, outside, tools, tool, leaseEvents };
}

for (const mode of ["cli", "desktop"]) {
  test(`[${mode}] read_file reads ranges, line numbers, and rejects binary/dir inputs`, async () => {
    const { tool } = makeFixture(mode);
    const full = await tool("read_file").run({ path: "README.md" });
    assert.equal(full, "# title\nTODO line two\nline three\n");

    const ranged = await tool("read_file").run({ path: "README.md", offset: 2, limit: 1, line_numbers: true });
    assert.equal(ranged, "2: TODO line two");

    await assert.rejects(tool("read_file").run({ path: "bin.dat" }), /binary file/);
    await assert.rejects(tool("read_file").run({ path: "src" }));
  });

  test(`[${mode}] write_file creates parent dirs, overwrites files, and records lease metadata`, async () => {
    const { root, tool, leaseEvents } = makeFixture(mode);
    const created = await tool("write_file").run({ path: "nested/dir/hello.txt", content: "first\n" });
    assert.match(created, /wrote /);
    assert.equal(readFileSync(path.join(root, "nested", "dir", "hello.txt"), "utf8"), "first\n");

    await tool("write_file").run({ path: "nested/dir/hello.txt", content: "" });
    assert.equal(readFileSync(path.join(root, "nested", "dir", "hello.txt"), "utf8"), "");

    if (mode === "desktop") {
      assert.equal(leaseEvents.length, 4);
      assert.equal(leaseEvents[0].subject.baseVersion, null);
      assert.equal(leaseEvents[1].type, "release");
      assert.equal(leaseEvents[2].subject.baseVersion, hash("first\n"));
      assert.equal(leaseEvents[3].type, "release");
    }
  });

  test(`[${mode}] edit_file handles single replacement, edits[], replace_all, and error guards`, async () => {
    const { root, tool, leaseEvents } = makeFixture(mode);
    const single = await tool("edit_file").run({ path: "src/a.mjs", old_string: "needle = 1", new_string: "needle = 10" });
    assert.match(single, /edited /);
    assert.equal(readFileSync(path.join(root, "src", "a.mjs"), "utf8"), "export const needle = 10;\nexport const other = 2;\n");

    await tool("write_file").run({ path: "dup.txt", content: "foo bar foo\nkeep\n" });
    await assert.rejects(tool("edit_file").run({ path: "dup.txt", old_string: "foo", new_string: "baz" }), /not unique/);
    await assert.rejects(tool("edit_file").run({ path: "dup.txt", old_string: "", new_string: "baz" }), /non-empty/);
    await assert.rejects(tool("edit_file").run({ path: "dup.txt", old_string: "missing", new_string: "baz" }), /not found/);
    assert.equal(readFileSync(path.join(root, "dup.txt"), "utf8"), "foo bar foo\nkeep\n");

    const multi = await tool("edit_file").run({
      path: "dup.txt",
      edits: [
        { old_string: "foo", new_string: "baz", replace_all: true },
        { old_string: "baz bar baz", new_string: "done" },
      ],
    });
    assert.match(multi, /edited /);
    assert.equal(readFileSync(path.join(root, "dup.txt"), "utf8"), "done\nkeep\n");

    if (mode === "desktop") {
      const editAcquires = leaseEvents.filter(e => e.type === "acquire" && e.subject.tool === "edit_file");
      assert.equal(editAcquires.length, 2);
      assert.equal(editAcquires[1].subject.baseVersion, hash("foo bar foo\nkeep\n"));
      assert.equal(editAcquires[1].subject.args.content, "done\nkeep\n");
    }
  });

  test(`[${mode}] list_dir sorts entries, marks directories, and handles empty dirs`, async () => {
    const { tool } = makeFixture(mode);
    const top = await tool("list_dir").run({});
    const lines = top.split("\n");
    assert.ok(lines.includes("README.md"));
    assert.ok(lines.includes("src/"));
    assert.ok(lines.includes("empty-dir/"));
    assert.equal(await tool("list_dir").run({ path: "empty-dir" }), "[empty]");
    assert.equal(await tool("list_dir").run({ path: "src/sub" }), "b.mjs");
  });

  test(`[${mode}] grep searches text files, skips ignored dirs/binary, and honors glob & caps`, async () => {
    const { tool } = makeFixture(mode);
    const all = await tool("grep").run({ pattern: "needle" });
    assert.match(all, /src\/a\.mjs:1:export const needle = 1;/);
    assert.match(all, /src\/sub\/b\.mjs:1:\/\/ TODO: nested needle/);
    assert.doesNotMatch(all, /node_modules/);
    assert.doesNotMatch(all, /\.git\//);

    const byGlob = await tool("grep").run({ pattern: "TODO", glob: "*.mjs" });
    assert.match(byGlob, /src\/sub\/b\.mjs:1:/);
    assert.doesNotMatch(byGlob, /README\.md/);

    const byCase = await tool("grep").run({ pattern: "todo", ignore_case: true });
    assert.match(byCase, /README\.md:2:/);

    const capped = await tool("grep").run({ pattern: "needle", max_results: 1 });
    assert.match(capped, /capped at 1 matches/);

    assert.match(await tool("grep").run({ pattern: "[" }), /^ERROR: invalid regex:/);
    assert.equal(await tool("grep").run({ pattern: "DOES_NOT_EXIST_ANYWHERE" }), "[no matches]");
  });

  test(`[${mode}] glob matches *, **, ? and respects directory boundaries`, async () => {
    const { tool } = makeFixture(mode);
    assert.equal(await tool("glob").run({ pattern: "src/**/*.mjs" }), "src/a.mjs\nsrc/abcbar.mjs\nsrc/sub/b.mjs");
    assert.equal(await tool("glob").run({ pattern: "src/**/bar.mjs" }), "[no files matched]");
    assert.equal(await tool("glob").run({ pattern: "*.md" }), "README.md");
    assert.equal(await tool("glob").run({ pattern: "src/?.mjs" }), "src/a.mjs");
    const out = await tool("glob").run({ pattern: "**/*" });
    assert.doesNotMatch(out, /node_modules/);
    assert.doesNotMatch(out, /\.git\//);
  });

  test(`[${mode}] path traversal and symlink escapes are refused across every file tool`, async () => {
    const { tool, leaseEvents } = makeFixture(mode);
    for (const p of ["../outside.txt", "escape/secret.txt"]) {
      await assert.rejects(tool("read_file").run({ path: p }));
      await assert.rejects(tool("write_file").run({ path: p, content: "pwned" }));
      await assert.rejects(tool("edit_file").run({ path: p, old_string: "a", new_string: "b" }));
    }
    for (const p of ["..", "escape"]) {
      await assert.rejects(tool("list_dir").run({ path: p }));
      await assert.rejects(tool("grep").run({ pattern: "SECRET", path: p }));
      await assert.rejects(tool("glob").run({ pattern: "*", path: p }));
    }
    assert.equal(leaseEvents.length, 0);
  });

  test(`[${mode}] boundary rules deny out-of-workspace paths and protect sensitive desktop files`, async () => {
    const { root, tool, leaseEvents } = makeFixture(mode);
    await assert.rejects(tool("read_file").run({ path: "/etc/passwd" }));
    await assert.rejects(tool("write_file").run({ path: "/tmp/bitcode-forbidden-write.txt", content: "x" }));

    if (mode === "desktop") {
      for (const denied of [".ssh/id", ".aws/credentials", ".bitcode/state.json", ".gnupg/secring"]) {
        await assert.rejects(tool("read_file").run({ path: denied }), { code: "PATH_DENIED" });
        await assert.rejects(tool("write_file").run({ path: denied, content: "x" }), { code: "PATH_DENIED" });
        await assert.rejects(tool("edit_file").run({ path: denied, old_string: "needle", new_string: "x" }), { code: "PATH_DENIED" });
      }
      for (const dir of [".ssh", ".aws", ".bitcode", ".gnupg"]) {
        await assert.rejects(tool("list_dir").run({ path: dir }), { code: "PATH_DENIED" });
        await assert.rejects(tool("grep").run({ pattern: "needle", path: dir }), { code: "PATH_DENIED" });
        await assert.rejects(tool("glob").run({ pattern: "*", path: dir }), { code: "PATH_DENIED" });
      }
      await assert.rejects(tool("write_file").run({ path: ".git/config", content: "x" }), { code: "PATH_DENIED" });
      await assert.rejects(tool("edit_file").run({ path: ".git/config", old_string: "needle", new_string: "x" }), { code: "PATH_DENIED" });

      const grepOut = await tool("grep").run({ pattern: "needle" });
      assert.match(grepOut, /src\/a\.mjs/);
      assert.doesNotMatch(grepOut, /\.(ssh|aws|bitcode|gnupg)/);
      assert.equal(await tool("grep").run({ pattern: "ssh_only_token" }), "[no matches]");

      const globOut = await tool("glob").run({ pattern: "**/*" });
      assert.match(globOut, /src\/a\.mjs/);
      assert.doesNotMatch(globOut, /\.(ssh|aws|bitcode|gnupg)/);
      assert.equal(await tool("glob").run({ pattern: ".ssh/*" }), "[no files matched]");
      assert.equal(leaseEvents.length, 0);
    } else {
      const absInside = path.join(root, "README.md");
      assert.match(await tool("read_file").run({ path: absInside }), /# title/);
    }
  });
}

test("shared file-tools registry preserves exports, schemas, readFile/beforeWrite hooks, and stale-hash guards", async () => {
  for (const name of ["readFileTool", "writeFileTool", "editFileTool", "listDirTool", "grepTool", "globTool", "applyEdits", "createFileTools"]) {
    assert.equal(cliTools[name], fileTools[name], `src/tools.mjs re-exports ${name}`);
  }

  const cliSet = createFileTools({ root: process.cwd() });
  const deskSet = createFileTools({
    root: "/workspace",
    resolvePath: (r, p, o) => workspacePath(r, p, o),
    filterSearchOutput: x => x,
    writeFile: async () => "ok",
    editFile: async () => "ok",
  });
  assert.deepEqual(
    cliSet.map(t => ({ name: t.name, mutating: t.mutating, parameters: t.parameters })),
    deskSet.map(t => ({ name: t.name, mutating: t.mutating, parameters: t.parameters })),
  );

  const root = mkdtempSync(path.join(os.tmpdir(), "bc-hooks-"));
  writeFileSync(path.join(root, "f.txt"), "hello\n");
  const events = [];
  const hooked = createFileTools({
    root,
    readHashes: new Map(),
    readFile: async (args, ctx) => {
      events.push(["read", args.path, ctx.abs]);
      return `custom:${readFileSync(ctx.abs, "utf8")}`;
    },
    beforeWrite: async (info) => {
      events.push(["before", info.tool, info.path]);
      return () => events.push(["release", info.tool, info.path]);
    },
  });
  const get = n => hooked.find(t => t.name === n);
  assert.equal(await get("read_file").run({ path: "f.txt" }), "custom:hello\n");
  await assert.rejects(get("read_file").run({ path: "../outside" }));
  await get("write_file").run({ path: "g.txt", content: "world\n" });
  await get("edit_file").run({ path: "g.txt", old_string: "world", new_string: "universe" });
  assert.deepEqual(events, [
    ["read", "f.txt", path.join(root, "f.txt")],
    ["before", "write_file", "g.txt"],
    ["release", "write_file", "g.txt"],
    ["before", "edit_file", "g.txt"],
    ["release", "edit_file", "g.txt"],
  ]);

  const unhooked = createFileTools({ root, readHashes: new Map() });
  const uget = n => unhooked.find(t => t.name === n);
  await uget("read_file").run({ path: "g.txt" });
  writeFileSync(path.join(root, "g.txt"), "external change\n");
  await assert.rejects(uget("edit_file").run({ path: "g.txt", old_string: "external", new_string: "x" }), /stale file hash/);
  await assert.rejects(uget("write_file").run({ path: "g.txt", content: "x" }), /stale file hash/);
  await assert.rejects(uget("write_file").run({ path: "missing.txt", content: "x", expected_hash: "deadbeef" }), /stale file hash/);
});
