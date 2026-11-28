// CLI and Desktop ship under one version. `--check` fails when the package
// manifests disagree; `--set <version>` writes the same version to all of them.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VERSIONED_MANIFESTS = ["package.json", "package-lock.json", "desktop/package.json", "desktop/package-lock.json"];
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const read = (root, file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));

export function manifestVersions(root = projectRoot) {
  return Object.fromEntries(VERSIONED_MANIFESTS.flatMap(file => {
    const json = read(root, file);
    const entries = [[file, json.version]];
    if (json.packages?.[""]) entries.push([`${file} packages[""]`, json.packages[""].version]);
    return entries;
  }));
}

export function mismatchedVersions(root = projectRoot) {
  const versions = manifestVersions(root);
  const expected = versions["package.json"];
  return Object.entries(versions).filter(([, version]) => version !== expected).map(([where, version]) => `${where}: ${version} (expected ${expected})`);
}

export function setVersion(version, root = projectRoot) {
  if (!SEMVER.test(version)) throw new Error(`not a semantic version: ${version}`);
  for (const file of VERSIONED_MANIFESTS) {
    const json = read(root, file);
    json.version = version;
    if (json.packages?.[""]) json.packages[""].version = version;
    writeFileSync(path.join(root, file), JSON.stringify(json, null, 2) + "\n");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, value] = process.argv.slice(2);
  if (flag === "--set" && value) setVersion(value);
  else if (flag !== "--check") { console.error("usage: node scripts/version.mjs --check | --set <version>"); process.exit(2); }
  const problems = mismatchedVersions();
  if (problems.length) { console.error("versions differ:\n  " + problems.join("\n  ")); process.exit(1); }
  console.log(`version ${manifestVersions()["package.json"]}`);
}
