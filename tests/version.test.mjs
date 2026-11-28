import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { manifestVersions, mismatchedVersions, setVersion } from "../scripts/version.mjs";

function fixture(versions) {
  const root = mkdtempSync(path.join(tmpdir(), "bitcode-version-"));
  mkdirSync(path.join(root, "desktop"));
  const [cli, desktop] = versions;
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "bitcode", version: cli }));
  writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ version: cli, packages: { "": { version: cli } } }));
  writeFileSync(path.join(root, "desktop/package.json"), JSON.stringify({ name: "bitcode-desktop", version: desktop }));
  writeFileSync(path.join(root, "desktop/package-lock.json"), JSON.stringify({ version: desktop, packages: { "": { version: desktop } } }));
  return root;
}

test("CLI and Desktop manifests in the repository share one version", () => {
  assert.deepEqual(mismatchedVersions(), []);
});

test("a Desktop version that differs from the CLI is reported", () => {
  const root = fixture(["0.4.0", "0.3.0"]);
  try {
    assert.deepEqual(mismatchedVersions(root).length, 3);
    assert.match(mismatchedVersions(root)[0], /desktop\/package\.json: 0\.3\.0 \(expected 0\.4\.0\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setVersion writes every manifest and rejects non-semver input", () => {
  const root = fixture(["0.4.0", "0.3.0"]);
  try {
    setVersion("0.5.0", root);
    assert.ok(Object.values(manifestVersions(root)).every(v => v === "0.5.0"));
    assert.throws(() => setVersion("five", root), /not a semantic version/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
