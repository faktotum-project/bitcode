// Runs the test suite once with coverage and enforces line, branch and
// function thresholds per group of source files, read from the lcov report.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const COVERAGE_GROUPS = [
  { name: "src", match: file => file.startsWith("src/"), min: { lines: 78, branches: 74, functions: 73 } },
  { name: "agent core and finance", match: file => /^src\/(agent|runtime|permissions|subagents|tool-effects|secrets|child-env)\.mjs$|^src\/finance\//.test(file), min: { lines: 93, branches: 80, functions: 90 } },
];

export function parseLcov(text, root = projectRoot) {
  const files = [];
  let current = null;
  for (const line of text.split("\n")) {
    const [key, value = ""] = line.split(/:(.*)/s);
    if (key === "SF") current = { file: path.relative(root, value).split(path.sep).join("/"), lines: [0, 0], branches: [0, 0], functions: [0, 0] };
    else if (!current) continue;
    else if (key === "LF") current.lines[1] = Number(value);
    else if (key === "LH") current.lines[0] = Number(value);
    else if (key === "BRF") current.branches[1] = Number(value);
    else if (key === "BRH") current.branches[0] = Number(value);
    else if (key === "FNF") current.functions[1] = Number(value);
    else if (key === "FNH") current.functions[0] = Number(value);
    else if (key === "end_of_record") { files.push(current); current = null; }
  }
  return files;
}

export function summarize(files, group) {
  const selected = files.filter(f => group.match(f.file));
  const percent = metric => {
    const [hit, found] = selected.reduce(([h, f], file) => [h + file[metric][0], f + file[metric][1]], [0, 0]);
    return found ? (hit / found) * 100 : 100;
  };
  const actual = { lines: percent("lines"), branches: percent("branches"), functions: percent("functions") };
  const failures = Object.entries(group.min).filter(([metric, min]) => actual[metric] < min).map(([metric, min]) => `${metric} ${actual[metric].toFixed(2)}% < ${min}%`);
  return { name: group.name, files: selected.length, actual, failures };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = path.join(projectRoot, "coverage", "lcov.info");
  mkdirSync(path.dirname(report), { recursive: true });
  const tests = readdirSync(path.join(projectRoot, "tests")).filter(f => f.endsWith(".test.mjs")).map(f => path.join("tests", f));
  const run = spawnSync(process.execPath, [
    "--test", "--test-timeout=30000", "--experimental-test-coverage", "--test-coverage-include=src/**",
    "--test-reporter=dot", "--test-reporter-destination=stdout",
    "--test-reporter=lcov", `--test-reporter-destination=${report}`,
    ...tests,
  ], { cwd: projectRoot, stdio: "inherit" });
  if (run.status !== 0) process.exit(run.status ?? 1);
  const files = parseLcov(readFileSync(report, "utf8"));
  let failed = false;
  for (const group of COVERAGE_GROUPS) {
    const result = summarize(files, group);
    const numbers = Object.entries(result.actual).map(([metric, value]) => `${metric} ${value.toFixed(2)}%`).join(", ");
    console.log(`coverage ${result.name} (${result.files} files): ${numbers}`);
    for (const failure of result.failures) { console.error(`  below threshold: ${failure}`); failed = true; }
  }
  if (failed) process.exit(1);
}
