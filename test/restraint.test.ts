import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzePr, parseSignalGateYaml, parseYamlSubset, renderCard, resolveConfig,
  ConfigError, NEVER_AUTO_CLOSES, YamlError, type PullRequestInput,
} from "../src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

// ---------------------------------------------------------- .signal-gate.yml

test("YAML config: nested maps, flow maps, block/flow lists, snake_case", () => {
  const cfg = parseSignalGateYaml(`
# rules live in the repo
thresholds:
  large: { files: 10, lines: 400 }
  generated_heavy:
    min_lines: 100
    min_share: 0.5
ignore_paths:
  - "dist/**"
  - '**/*.snap'
disable_signals: [no-linked-issue, vague-title]
require_tests: false
newcomer_friendly: true
min_body_length: 30
`);
  assert.equal(cfg.thresholds.large.files, 10);
  assert.equal(cfg.thresholds.generatedHeavy.minShare, 0.5);
  assert.deepEqual(cfg.ignorePaths, ["dist/**", "**/*.snap"]);
  assert.deepEqual(cfg.disableSignals, ["no-linked-issue", "vague-title"]);
  assert.equal(cfg.requireTests, false);
  assert.equal(cfg.minBodyLength, 30);
  // camelCase also works in YAML; empty file = defaults.
  assert.equal(parseSignalGateYaml("requireTests: false").requireTests, false);
  assert.equal(parseSignalGateYaml("# nothing\n").requireTests, true);
});

test("YAML parser rejects what it does not support, with line numbers", () => {
  for (const bad of [
    "a:\n\tb: 1",            // tab
    "a: &anchor 1",          // anchor
    "a: |\n  block",         // block scalar
    "a: 1\na: 2",            // duplicate key
    "just some text",        // not a mapping
    "a: [1, 2",              // unbalanced flow
    "---\na: 1",             // multi-document
  ]) assert.throws(() => parseYamlSubset(bad), YamlError, bad);
  assert.throws(() => parseSignalGateYaml("require_tests: maybe"), ConfigError);
  assert.throws(() => parseSignalGateYaml("disabel_signals: []"), ConfigError, "typos still error");
});

// ---------------------------------------------------------- never auto-close

test("never auto-closes/comments/labels/LLM: config keys are hard errors", () => {
  assert.equal(NEVER_AUTO_CLOSES, true);
  for (const key of ["autoClose", "auto_close", "autoLabel", "comment", "stickyComment", "llm", "model", "aiDetection"]) {
    assert.throws(() => resolveConfig({ [key]: true }), /never/, key);
    assert.throws(() => parseSignalGateYaml(`${key}: true`), ConfigError, key);
  }
});

test("CLI: --comment/--auto-close flags refused; .signal-gate.yml auto-loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "osg-restraint-"));
  const pr = join(dir, "pr.json");
  writeFileSync(pr, JSON.stringify({
    title: "feat: add a thing without any tests",
    body: "Fixes #12. Verified manually.",
    files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
  }));
  const run = (args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: dir });
  for (const flag of ["--comment", "--auto-close", "--label"]) {
    const r = run([pr, flag]);
    assert.equal(r.status, 2, flag);
    assert.match(r.stderr, /never auto-closes/);
  }
  // No config: warn fires. With .signal-gate.yml disabling tests: silent.
  assert.match(run([pr]).stdout, /no tests touched/);
  writeFileSync(join(dir, ".signal-gate.yml"), "require_tests: false\n");
  assert.doesNotMatch(run([pr]).stdout, /no tests touched/);
  assert.match(run([pr, "--no-config"]).stdout, /no tests touched/);
  // JSON output is the other (only) surface.
  const json = run([pr, "--format", "json"]);
  assert.equal(JSON.parse(json.stdout).attention, "low");
});

// ---------------------------------------------------------- newcomer friendly

const newcomerPr = (association?: string): PullRequestInput => ({
  title: "update stuff",
  body: "",
  author_association: association,
  files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
});

test("newcomer-friendly: process nags soften, risk signals unchanged", () => {
  const fresh = analyzePr(newcomerPr("FIRST_TIME_CONTRIBUTOR"));
  assert.equal(fresh.stats.newcomer, true);
  assert.equal(fresh.attention, "low", "two softened infos must not read as high");
  const sev = Object.fromEntries(fresh.signals.map((s) => [s.id, s.severity]));
  assert.equal(sev["code-without-tests"], "info");
  assert.equal(sev["empty-description"], "info");
  assert.ok(!("vague-title" in sev), "info nags suppressed for newcomers");
  assert.match(renderCard(newcomerPr("FIRST_TIMER"), fresh), /never auto-closes/);

  const regular = analyzePr(newcomerPr("MEMBER"));
  assert.equal(regular.stats.newcomer, false);
  assert.equal(regular.attention, "high");
  assert.equal(regular.signals.find((s) => s.id === "code-without-tests")?.severity, "warn");

  // Opting out judges everyone identically.
  const strict = analyzePr(newcomerPr("FIRST_TIMER"), { newcomerFriendly: false });
  assert.equal(strict.stats.newcomer, false);
  assert.equal(strict.attention, "high");

  // Risk signals do not soften: a newcomer touching CI still warns.
  const ci = analyzePr({
    title: "ci: tweak workflow for the build matrix",
    body: "Fixes #1. Verified locally with the full test suite run.",
    author_association: "NONE",
    files: [{ filename: ".github/workflows/ci.yml", additions: 5, deletions: 1 }],
  });
  assert.equal(ci.signals.find((s) => s.id === "ci-workflow-changed")?.severity, "warn");
});

test("no-verification is a presence check, not an LLM judgement of claims", () => {
  const a = analyzePr({
    title: "fix: parser edge case in empty input handling",
    body: "Fixes #12. This definitely works, trust me, I checked everything thoroughly.",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
  });
  // "checked" is present, so no signal — signal-gate does not grade truth.
  assert.ok(!a.signals.some((s) => s.id === "no-verification"));
  const b = analyzePr({
    title: "fix: parser edge case in empty input handling",
    body: "Fixes #12. A long description with no mention of how it was validated at all.",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
  });
  const sig = b.signals.find((s) => s.id === "no-verification");
  assert.match(sig?.detail ?? "", /does not judge whether a verification claim is true/);
});
