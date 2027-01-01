import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzeBatch,
  analyzePr,
  renderBatchGithubAnnotations,
  renderGithubAnnotations,
  GITHUB_ANNOTATION_LIMIT_PER_SEVERITY,
  type Analysis,
  type PullRequestInput,
  type Signal,
} from "../src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "osg-github-test-"));

function writeJson(name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}
function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: dir });
}

const cleanPr: PullRequestInput = {
  number: 7,
  title: "fix: parser edge case in empty input",
  body: "Fixes #12. Verified with npm test.",
  files: [
    { filename: "src/parse.ts", additions: 10, deletions: 2 },
    { filename: "test/parse.test.ts", additions: 20, deletions: 0 },
  ],
};
const warnPr: PullRequestInput = {
  title: "feat: add a thing without any tests",
  body: "Fixes #12. Verified manually.",
  files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
};

function fakeAnalysis(signals: Signal[]): Analysis {
  return {
    signals,
    attention: "high",
    stats: {
      files: 1, countedFiles: 1, ignoredFiles: 0, generatedFiles: 0,
      renamedFiles: 0, binaryFiles: 0, newcomer: false,
      additions: 1, deletions: 0, categories: {},
    },
  };
}
const fakeSignal = (severity: Signal["severity"], detail = "detail"): Signal => ({
  id: "huge-diff", severity, title: "Title", detail,
});

test("github: clean PR emits one ::notice naming the PR", () => {
  const out = renderGithubAnnotations(cleanPr, analyzePr(cleanPr));
  assert.match(out, /^::notice title=oss-signal-gate::.*PR #7.*no signals/);
  assert.equal(out.split("\n").length, 1);
});

test("github: warn signal becomes ::warning with signal id in title", () => {
  const out = renderGithubAnnotations(warnPr, analyzePr(warnPr));
  assert.ok(out.includes("::warning title=oss-signal-gate%3A code-without-tests::"));
});

test("github: alert/info map to ::error/::notice", () => {
  const out = renderGithubAnnotations(warnPr, fakeAnalysis([
    fakeSignal("alert"), fakeSignal("info"),
  ]));
  assert.ok(out.startsWith("::error title="));
  assert.ok(out.includes("\n::notice title="));
});

test("github: untrusted text cannot forge a workflow command", () => {
  const evil = "boom\n::error title=pwned::fake\r\n::set-output name=x::y 100%";
  const out = renderGithubAnnotations(warnPr, fakeAnalysis([fakeSignal("warn", evil)]));
  // One physical line only, and the payload survives only escaped.
  assert.equal(out.split("\n").length, 1);
  assert.ok(!out.includes("\n::error"));
  assert.ok(out.includes("%0A%3A%3Aerror") || out.includes("%0A::error title%3D") || out.includes("%0A"));
  assert.ok(out.includes("100%25"));
});

test("github: title property escapes ':' and ','", () => {
  const batch = analyzeBatch([{ id: "a:b,c.json", error: "bad, input: nope" }]);
  const out = renderBatchGithubAnnotations(batch);
  assert.ok(out.startsWith("::error title=oss-signal-gate%3A a%3Ab%2Cc.json%3A input error::"));
});

test("github: per-severity cap folds the rest into a summary ::notice", () => {
  const signals = Array.from({ length: 13 }, () => fakeSignal("warn"));
  const out = renderGithubAnnotations(warnPr, fakeAnalysis(signals));
  const lines = out.split("\n");
  assert.equal(lines.filter((l) => l.startsWith("::warning")).length,
    GITHUB_ANNOTATION_LIMIT_PER_SEVERITY);
  assert.match(lines[lines.length - 1], /^::notice .*3 more warn signal\(s\) not shown/);
});

test("github: maxPerSeverity 0 folds everything; invalid values throw", () => {
  const out = renderGithubAnnotations(warnPr, fakeAnalysis([fakeSignal("alert")]),
    { maxPerSeverity: 0 });
  assert.match(out, /^::notice .*1 more alert signal\(s\) not shown/);
  assert.throws(() => renderGithubAnnotations(warnPr, fakeAnalysis([]),
    { maxPerSeverity: -1 }), RangeError);
  assert.throws(() => renderGithubAnnotations(warnPr, fakeAnalysis([]),
    { maxPerSeverity: 1.5 }), RangeError);
});

test("github batch: labels carry PR identity, errors are ::error, cap is shared", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: `pr${i}.json`,
    pr: { ...warnPr, number: 100 + i },
  }));
  const batch = analyzeBatch([...many, { id: "broken.json", error: "not JSON" }]);
  const out = renderBatchGithubAnnotations(batch);
  const lines = out.split("\n");
  // 12 warn signals share the 10-warning step budget.
  assert.equal(lines.filter((l) => l.startsWith("::warning")).length, 10);
  assert.ok(lines.some((l) => l.includes("broken.json") && l.startsWith("::error")));
  assert.ok(lines.some((l) => l.includes("#100")));
  assert.match(lines[lines.length - 1], /2 more warn signal\(s\) not shown/);
});

test("github batch: all-clean queue emits one ::notice", () => {
  const batch = analyzeBatch([{ id: "a.json", pr: cleanPr }]);
  const out = renderBatchGithubAnnotations(batch);
  assert.match(out, /^::notice .*1 PR\(s\) analyzed, no signals/);
  assert.equal(out.split("\n").length, 1);
});

test("CLI: --format github single + fail-on exit codes unchanged", () => {
  const warn = writeJson("warn.json", warnPr);
  const clean = writeJson("clean.json", cleanPr);
  let r = run([warn, "--no-config", "--format", "github"]);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes("::warning"));
  r = run([warn, "--no-config", "--format", "github", "--fail-on", "warn"]);
  assert.equal(r.status, 1);
  r = run([clean, "--no-config", "--format", "github", "--fail-on", "warn"]);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes("::notice"));
  r = run([warn, "--no-config", "--format", "yaml"]);
  assert.equal(r.status, 2);
});

test("CLI: batch --format github, input error exits 2 with ::error", () => {
  const warn = writeJson("b-warn.json", warnPr);
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{nope");
  const r = run(["batch", warn, broken, "--no-config", "--format", "github"]);
  assert.equal(r.status, 2);
  assert.ok(r.stdout.includes("::warning"));
  assert.ok(r.stdout.includes("::error"));
});
