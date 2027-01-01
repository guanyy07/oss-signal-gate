import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "osg-test-"));

function writeJson(name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

function run(args: string[], input?: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input,
    cwd: dir, // no .oss-signal-gate.json here unless a test creates one
  });
}

const clean = writeJson("clean.json", {
  title: "fix: parser edge case in empty input",
  body: "Fixes #12. Verified with npm test.",
  files: [
    { filename: "src/parse.ts", additions: 10, deletions: 2 },
    { filename: "test/parse.test.ts", additions: 20, deletions: 0 },
  ],
});
const warnPr = writeJson("warn.json", {
  title: "feat: add a thing without any tests",
  body: "Fixes #12. Verified manually.",
  files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
});
const alertPr = writeJson("alert.json", {
  title: "feat: rewrite everything all at once",
  body: "Fixes #12. Verified with npm test.",
  files: Array.from({ length: 60 }, (_, i) => ({
    filename: `src/f${i}.ts`,
    additions: 10,
    deletions: 0,
  })),
});

test("CLI: clean PR prints card, exit 0", () => {
  const r = run([clean, "--no-config"]);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes("No signals"));
});

test("CLI: --format json emits parseable analysis", () => {
  const r = run([warnPr, "--no-config", "--format", "json"]);
  assert.equal(r.status, 0);
  const parsed = JSON.parse(r.stdout);
  assert.ok(parsed.signals.some((s: { id: string }) => s.id === "code-without-tests"));
});

test("CLI: stdin input with '-'", () => {
  const r = run(["-", "--no-config"], JSON.stringify({
    title: "fix: parser edge case in empty input",
    body: "Fixes #12. Verified with npm test.",
    files: [],
  }));
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes("OSS Signal Gate"));
});

test("CLI: --fail-on warn/alert exit 1 but still print the card", () => {
  const warn = run([warnPr, "--no-config", "--fail-on", "warn"]);
  assert.equal(warn.status, 1);
  assert.ok(warn.stdout.includes("Code changed, no tests touched"));

  // warn-level PR does not trip fail-on alert
  assert.equal(run([warnPr, "--no-config", "--fail-on", "alert"]).status, 0);
  // alert trips both warn and alert; never always passes
  assert.equal(run([alertPr, "--no-config", "--fail-on", "alert"]).status, 1);
  assert.equal(run([alertPr, "--no-config", "--fail-on", "warn"]).status, 1);
  assert.equal(run([alertPr, "--no-config", "--fail-on", "never"]).status, 0);
  assert.equal(run([clean, "--no-config", "--fail-on", "warn"]).status, 0);
});

test("CLI: --config is honoured", () => {
  const cfg = writeJson("cfg.json", { requireTests: false });
  const r = run([warnPr, "--config", cfg, "--fail-on", "warn"]);
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes("no tests touched"));
});

test("CLI: .oss-signal-gate.json auto-loads from cwd, --no-config skips it", () => {
  writeJson(".oss-signal-gate.json", { requireTests: false });
  try {
    assert.equal(run([warnPr, "--fail-on", "warn"]).status, 0);
    assert.equal(run([warnPr, "--no-config", "--fail-on", "warn"]).status, 1);
  } finally {
    writeFileSync(join(dir, ".oss-signal-gate.json"), "{}");
  }
});

test("CLI: --help and --version exit 0", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("--fail-on"));
  assert.ok(help.stdout.includes("Exit codes"));
  const version = run(["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("CLI: bad usage/input/config exit 2 with a friendly error", () => {
  const cases: string[][] = [
    [], // missing input
    ["--bogus"],
    [clean, "--format", "yaml"],
    [clean, "--fail-on", "sometimes"],
    [clean, "--config"], // missing value
    [join(dir, "does-not-exist.json")],
    [writeJson("broken.json", "{not json")],
    [writeJson("shape.json", { title: 42, files: [] })],
    [writeJson("shape2.json", { title: "x", files: "nope" })],
    [writeJson("shape3.json", { title: "x", files: [{ additions: 1 }] })],
    [clean, "--config", writeJson("badcfg.json", { unknownKey: true })],
    [clean, "--config", writeJson("badcfg2.json", "{oops")],
    [clean, "extra.json"],
  ];
  for (const args of cases) {
    const r = run(args);
    assert.equal(r.status, 2, `args ${JSON.stringify(args)} -> ${r.status}: ${r.stderr}`);
    assert.ok(r.stderr.includes("oss-signal-gate: error:"), r.stderr);
  }
});

test("CLI: --gitattributes marks linguist-generated paths as generated", () => {
  const pr = writeJson("gen.json", {
    title: "feat: regenerate the API client bindings",
    body: "Fixes #12. Verified with npm test.",
    files: [{ filename: "src/api/client.ts", additions: 3000, deletions: 0 }],
  });
  const ga = join(dir, "gitattributes.txt");
  writeFileSync(ga, "src/api/** linguist-generated\n");
  const withGa = run([pr, "--gitattributes", ga, "--format", "json"]);
  assert.equal(withGa.status, 0);
  assert.equal(JSON.parse(withGa.stdout).stats.generatedFiles, 1);
  // Missing attributes file is a usage error, not silently ignored.
  assert.equal(run([pr, "--gitattributes", join(dir, "nope")]).status, 2);
});

test("CLI: previous_filename drives rename checks; malformed values are errors", () => {
  const renamed = writeJson("renamed-ci.json", {
    title: "chore: tidy up the workflow files",
    body: "Fixes #12. Verified with npm test.",
    files: [{
      filename: ".github/workflows/ci.yml.disabled",
      previous_filename: ".github/workflows/ci.yml",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  const r = run([renamed, "--no-config"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /CI\/workflow files changed/);
  assert.match(r.stdout, /ci\.yml → .*ci\.yml\.disabled/);

  for (const bad of [42, "", null]) {
    const input = writeJson("bad-prev.json", {
      title: "chore: tidy up the workflow files",
      body: "Fixes #12. Verified with npm test.",
      files: [{
        filename: ".github/workflows/ci.yml.disabled",
        previous_filename: bad,
        additions: 0, deletions: 0, status: "renamed",
      }],
    });
    const badRun = run([input, "--no-config"]);
    assert.equal(badRun.status, 2, JSON.stringify(bad));
    assert.match(badRun.stderr, /previous_filename must be a non-empty string/);
  }
});
