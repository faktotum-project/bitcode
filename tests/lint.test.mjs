import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectLintFiles } from "../scripts/lint.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjs(full, out);
    else if (entry.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

test("lint discovery skips dependencies, scratch copies and build output", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-lint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const included = path.join(root, "src", "feature.mjs");
  mkdirSync(path.dirname(included), { recursive: true });
  writeFileSync(included, "export const valid = true;\n");
  for (const directory of [".git/objects", "node_modules/package", ".work/clone", ".sats-build/output", "dist", "build", "release", "coverage"]) {
    const target = path.join(root, "src", directory);
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "invalid.mjs"), "export const broken =\n");
  }
  assert.deepEqual(collectLintFiles(root), [included]);
});

test("no source module in src/ or desktop/core/ exceeds 600 lines", () => {
  const files = [
    ...walkMjs(path.join(REPO_ROOT, "src")),
    ...walkMjs(path.join(REPO_ROOT, "desktop", "core")),
  ];
  assert.ok(files.some(f => f.includes(`${path.sep}src${path.sep}`)));
  assert.ok(files.some(f => f.includes(`${path.sep}desktop${path.sep}core${path.sep}`)));
  const offenders = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n").length - 1;
    if (lines > 600) offenders.push(`${path.relative(REPO_ROOT, file)}: ${lines} lines`);
  }
  assert.deepEqual(offenders, [], `modules above 600 lines:\n${offenders.join("\n")}`);
});
