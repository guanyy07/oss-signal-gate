import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzeBatch,
  analyzePr,
  renderBatchSummary,
  ConfigError,
  type PullRequestInput,
} from "../src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const EXAMPLES = fileURLToPath(new URL("../../examples/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "osg-batch-test-"));

function writeJson(name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

function run(args: string[], input?: string, cwd = dir) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input,
    cwd,
  });
}

const goodBody = "Fixes #12. Verified with npm test and a manual repro.";
const cleanPr: PullRequestInput = {
  title: "fix: parser edge case in empty input",
  body: goodBody,
  files: [
    { filename: "src/parse.ts", additions: 10, deletions: 2 },
    { filename: "test/parse.test.ts", additions: 20, deletions: 0 },
  ],
};
const infoPr: PullRequestInput = {
  title: "Fix typo in README installation section",
  body: "Corrects a typo. Verified by rendering locally.",
  files: [{ filename: "README.md", additions: 1, deletions: 1 }],
};
const warnPr = (additions = 10): PullRequestInput => ({
  title: "feat: add a thing without any tests",
  body: goodBody,
  files: [{ filename: "src/a.ts", additions, deletions: 0 }],
});
// Two warnings (no tests + empty description) => high attention, no alert.
const twoWarnPr: PullRequestInput = {
  title: "feat: rework the parser internals thoroughly",
  body: "",
  files: Array.from({ length: 19 }, (_, i) => ({
    filename: `src/f${i}.ts`,
    additions: 40,
    deletions: 0,
  })),
};
const alertPr: PullRequestInput = {
  title: "feat: rewrite everything all at once",
  body: goodBody,
  files: [
    ...Array.from({ length: 60 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      additions: 10,
      deletions: 0,
    })),
    { filename: "test/all.test.ts", additions: 5, deletions: 0 },
  ],
};

const order = (entries: Parameters<typeof analyzeBatch>[0], cfg?: unknown) =>
  analyzeBatch(entries, cfg).results.map((r) => r.id);

// --- library: ranking -------------------------------------------------------

test("batch ranks by attention, then highest severity", () => {
  const batch = analyzeBatch([
    { id: "clean", pr: cleanPr },
    { id: "info", pr: infoPr },
    { id: "warn", pr: warnPr() },
    { id: "two-warn", pr: twoWarnPr },
    { id: "alert", pr: alertPr },
  ]);
  assert.deepEqual(
    batch.results.map((r) => r.id),
    ["alert", "two-warn", "warn", "info", "clean"],
  );
  assert.deepEqual(batch.results.map((r) => r.rank), [1, 2, 3, 4, 5]);
  assert.deepEqual(batch.byAttention, { high: 2, medium: 1, low: 2 });
  assert.equal(batch.total, 5);
  assert.equal(batch.analyzed, 5);
  assert.equal(batch.errors, 0);
  // Per-PR analysis is exactly the single-PR analysis.
  const alert = batch.results[0];
  assert.deepEqual(alert.analysis, analyzePr(alertPr));
  assert.equal(alert.highestSeverity, "alert");
  assert.equal(alert.keySignals[0].id, "huge-diff");
  assert.match(alert.suggestedAction, /split/);
  assert.match(batch.results[4].suggestedAction, /quick review/);
});

test("batch tie-breaks: alert count, then warn count, before diff size", () => {
  const cfg = { repoConstraints: { forbiddenPaths: ["*.pem"] } };
  const oneAlertBig: PullRequestInput = {
    title: "feat: very large but otherwise tidy change",
    body: goodBody,
    files: [
      ...Array.from({ length: 60 }, (_, i) => ({
        filename: `src/f${i}.ts`,
        additions: 100,
        deletions: 0,
      })),
      { filename: "test/all.test.ts", additions: 5, deletions: 0 },
    ],
  };
  const twoAlertsSmall: PullRequestInput = {
    title: "feat: large change that also ships a key file",
    body: goodBody,
    files: [
      ...Array.from({ length: 51 }, (_, i) => ({
        filename: `src/g${i}.ts`,
        additions: 1,
        deletions: 0,
      })),
      { filename: "certs/key.pem", additions: 1, deletions: 0 },
      { filename: "test/all.test.ts", additions: 5, deletions: 0 },
    ],
  };
  assert.deepEqual(
    order(
      [
        { id: "one-alert", pr: oneAlertBig },
        { id: "two-alerts", pr: twoAlertsSmall },
      ],
      cfg,
    ),
    ["two-alerts", "one-alert"],
  );

  // Three warnings on a small diff outrank two warnings on a bigger diff.
  const threeWarn: PullRequestInput = {
    title: "feat: rework the parser and the CI pipeline",
    body: "",
    files: [
      { filename: "src/a.ts", additions: 5, deletions: 0 },
      { filename: ".github/workflows/ci.yml", additions: 5, deletions: 0 },
    ],
  };
  assert.deepEqual(
    order([
      { id: "two-warn", pr: twoWarnPr },
      { id: "three-warn", pr: threeWarn },
    ]),
    ["three-warn", "two-warn"],
  );
});

test("batch tie-breaks: diff size, counted files, then input order", () => {
  assert.deepEqual(
    order([
      { id: "small", pr: warnPr(10) },
      { id: "big", pr: warnPr(100) },
    ]),
    ["big", "small"],
  );
  const oneFile: PullRequestInput = {
    title: "feat: one file, one hundred lines, no tests",
    body: goodBody,
    files: [{ filename: "src/a.ts", additions: 100, deletions: 0 }],
  };
  const twoFiles: PullRequestInput = {
    title: "feat: two files, one hundred lines, no tests",
    body: goodBody,
    files: [
      { filename: "src/a.ts", additions: 50, deletions: 0 },
      { filename: "src/b.ts", additions: 50, deletions: 0 },
    ],
  };
  assert.deepEqual(
    order([
      { id: "one-file", pr: oneFile },
      { id: "two-files", pr: twoFiles },
    ]),
    ["two-files", "one-file"],
  );
  // Exact tie: input order wins, deterministically.
  assert.deepEqual(
    order([
      { id: "first", pr: warnPr() },
      { id: "second", pr: warnPr() },
    ]),
    ["first", "second"],
  );
});

test("batch: info signals (incl. first-pr) never move a PR up the queue", () => {
  const cfg = { contributorHistory: { enabled: true } };
  const veteran: PullRequestInput = {
    ...warnPr(),
    contributorHistory: { priorPrs: 5, priorMergedPrs: 2 },
  };
  const newcomer: PullRequestInput = {
    ...warnPr(),
    contributorHistory: { priorPrs: 0, priorMergedPrs: 0 },
  };
  const batch = analyzeBatch(
    [
      { id: "veteran", pr: veteran },
      { id: "newcomer", pr: newcomer },
    ],
    cfg,
  );
  // The newcomer carries an extra info signal but stays behind on the
  // exact-tie input order: being new is context, not queue priority.
  assert.deepEqual(batch.results.map((r) => r.id), ["veteran", "newcomer"]);
  assert.ok(
    batch.results[1].analysis!.signals.some((s) => s.id === "first-pr"),
  );
});

test("batch: error entries are listed after ranked PRs, never ranked", () => {
  const batch = analyzeBatch([
    { id: "broken.json", error: "input is not valid JSON: ..." },
    { id: "clean", pr: cleanPr },
    { id: "warn", pr: warnPr() },
  ]);
  assert.deepEqual(batch.results.map((r) => r.id), ["warn", "clean", "broken.json"]);
  const err = batch.results[2];
  assert.equal(err.rank, null);
  assert.equal(err.analysis, null);
  assert.match(err.error!, /not valid JSON/);
  assert.equal(batch.errors, 1);
  assert.equal(batch.analyzed, 2);
  const md = renderBatchSummary(batch);
  assert.ok(md.includes("1 input error(s)"));
  assert.ok(md.includes("**Input errors**"));
  assert.ok(md.includes("broken.json"));
});

test("batch: empty batch and invalid config throw", () => {
  assert.throws(() => analyzeBatch([]), /at least one/);
  assert.throws(
    () => analyzeBatch([{ id: "x", pr: cleanPr }], { unknownKey: true }),
    ConfigError,
  );
});

test("batch: default ids use the PR number when present", () => {
  const batch = analyzeBatch([{ pr: { ...cleanPr, number: 123 } }, { pr: warnPr() }]);
  assert.equal(batch.results[0].id, "pr-2");
  assert.equal(batch.results[1].id, "#123");
  assert.equal(batch.results[1].number, 123);
  assert.ok(renderBatchSummary(batch).includes("#123"));
});

test("batch summary escapes Markdown in titles", () => {
  const nasty: PullRequestInput = {
    title: "fix | [click](https://evil.example)\nsecond `line` \\ end",
    body: goodBody,
    files: cleanPr.files,
  };
  const md = renderBatchSummary(analyzeBatch([{ id: "a|b.json", pr: nasty }]));
  const row = md.split("\n").find((l) => l.startsWith("| 1 |"))!;
  assert.ok(row.includes("fix \\| \\[click\\](https://evil.example) second \\`line\\` \\\\ end"), row);
  assert.ok(row.includes("a\\|b.json"), row);
  // Exactly the 8 structural pipes are unescaped: the table is intact.
  assert.equal(row.replace(/\\\|/g, "").split("|").length - 1, 8, row);
});

// --- CLI --------------------------------------------------------------------

const cleanFile = writeJson("clean.json", cleanPr);
const warnFile = writeJson("warn.json", warnPr());
const alertFile = writeJson("alert.json", alertPr);

test("CLI batch: bundled examples rank high-attention first", () => {
  const files = ["clean-pr.json", "docs-pr.json", "low-effort-large-pr.json"].map(
    (f) => join(EXAMPLES, f),
  );
  const r = run(["batch", ...files, "--no-config"]);
  assert.equal(r.status, 0, r.stderr);
  const rows = r.stdout.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 3);
  assert.ok(rows[0].includes("low-effort-large-pr.json"), rows[0]);
  assert.ok(rows[0].includes("high (alert)"), rows[0]);
  assert.ok(rows[2].includes("clean-pr.json"), rows[2]);

  const j = run(["batch", ...files, "--no-config", "--format", "json"]);
  assert.equal(j.status, 0, j.stderr);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.total, 3);
  assert.equal(parsed.analyzed, 3);
  assert.equal(parsed.errors, 0);
  assert.deepEqual(parsed.byAttention, { high: 1, medium: 0, low: 2 });
  const top = parsed.results[0];
  assert.equal(top.rank, 1);
  assert.equal(top.attention, "high");
  assert.equal(top.highestSeverity, "alert");
  assert.equal(top.signalCounts.alert, 1);
  assert.equal(top.keySignals[0].id, "huge-diff");
  assert.equal(top.error, null);
  // Field naming matches single-PR JSON: signals/attention/stats.
  assert.equal(top.analysis.attention, "high");
  assert.ok(Array.isArray(top.analysis.signals));
  assert.equal(top.analysis.stats.countedFiles, 25);
});

test("CLI batch: --fail-on trips on any PR, summary always printed", () => {
  const warn = run(["batch", cleanFile, warnFile, "--no-config", "--fail-on", "warn"]);
  assert.equal(warn.status, 1);
  assert.ok(warn.stdout.includes("batch triage"));
  assert.equal(
    run(["batch", cleanFile, warnFile, "--no-config", "--fail-on", "alert"]).status,
    0,
  );
  assert.equal(
    run(["batch", cleanFile, alertFile, "--no-config", "--fail-on", "alert"]).status,
    1,
  );
  assert.equal(
    run(["batch", cleanFile, alertFile, "--no-config", "--fail-on", "never"]).status,
    0,
  );
  assert.equal(run(["batch", cleanFile, "--no-config", "--fail-on", "warn"]).status, 0);
});

test("CLI batch: bad files become error rows, exit 2, rest still rank", () => {
  const broken = writeJson("broken.json", "{not json");
  const shape = writeJson("shape.json", { title: 42, files: [] });
  const missing = join(dir, "does-not-exist.json");
  const r = run(["batch", broken, warnFile, shape, missing, "--no-config"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("3 input error(s)"), r.stdout);
  assert.ok(r.stdout.includes("**Input errors**"), r.stdout);
  assert.ok(r.stdout.includes("broken.json"), r.stdout);
  assert.ok(r.stdout.includes("not valid JSON"), r.stdout);
  assert.ok(r.stdout.includes('"title" must be a string'), r.stdout);
  assert.ok(r.stdout.includes("does-not-exist.json"), r.stdout);
  const rows = r.stdout.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes("warn.json"), rows[0]);

  // Error exit 2 takes precedence over a tripped --fail-on.
  const both = run([
    "batch", broken, warnFile, "--no-config", "--fail-on", "warn",
  ]);
  assert.equal(both.status, 2);
  assert.ok(both.stdout.includes("batch triage"));

  // JSON carries the same structure for error entries.
  const j = run(["batch", broken, warnFile, "--no-config", "--format", "json"]);
  assert.equal(j.status, 2);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.errors, 1);
  assert.equal(parsed.results[1].rank, null);
  assert.match(parsed.results[1].error, /not valid JSON/);
  assert.equal(parsed.results[1].analysis, null);
});

test("CLI batch: empty input is an error, not an empty table", () => {
  const none = run(["batch", "--no-config"]);
  assert.equal(none.status, 2);
  assert.ok(none.stderr.includes("at least one PR"), none.stderr);
  assert.ok(!none.stdout.includes("batch triage"));

  for (const input of ["", "\n\n  \n"]) {
    const r = run(["batch", "-", "--no-config"], input);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("no PRs"), r.stderr);
    assert.ok(!r.stdout.includes("batch triage"));
  }
});

test("CLI batch: NDJSON stdin, bad lines, duplicate stdin", () => {
  const ndjson = [JSON.stringify(cleanPr), "", JSON.stringify(warnPr())].join("\n");
  const r = run(["batch", "-", "--no-config"], ndjson);
  assert.equal(r.status, 0, r.stderr);
  const rows = r.stdout.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.ok(rows[0].includes("stdin:3"), rows[0]); // warn PR ranks first
  assert.ok(rows[1].includes("stdin:1"), rows[1]);

  const bad = run(
    ["batch", "-", "--no-config"],
    `${JSON.stringify(cleanPr)}\nnot json\n`,
  );
  assert.equal(bad.status, 2);
  assert.ok(bad.stdout.includes("stdin:2"), bad.stdout);
  assert.ok(bad.stdout.includes("not valid JSON"), bad.stdout);

  const dup = run(["batch", "-", "-", "--no-config"], ndjson);
  assert.equal(dup.status, 2);
  assert.ok(dup.stderr.includes("at most once"), dup.stderr);

  // Files and stdin can be mixed; input order is preserved for ties.
  const mixed = run(
    ["batch", cleanFile, "-", "--no-config"],
    JSON.stringify(warnPr()),
  );
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.ok(mixed.stdout.includes("stdin:1"), mixed.stdout);
});

test("CLI batch: config is shared with single mode", () => {
  const cfg = writeJson("cfg.json", { requireTests: false });
  const r = run(["batch", warnFile, "--config", cfg, "--fail-on", "warn"]);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!r.stdout.includes("code-without-tests"), r.stdout);

  // Auto-discovery from cwd, and --no-config skipping it, as in single mode.
  const sub = join(dir, "auto");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, ".oss-signal-gate.json"), JSON.stringify({ requireTests: false }));
  assert.equal(run(["batch", warnFile, "--fail-on", "warn"], undefined, sub).status, 0);
  assert.equal(
    run(["batch", warnFile, "--no-config", "--fail-on", "warn"], undefined, sub).status,
    1,
  );

  // Invalid config: fatal exit 2, no summary (same as single mode).
  const badCfg = writeJson("badcfg.json", { unknownKey: true });
  const bad = run(["batch", warnFile, "--config", badCfg]);
  assert.equal(bad.status, 2);
  assert.ok(!bad.stdout.includes("batch triage"));
  assert.ok(bad.stderr.includes("invalid config"), bad.stderr);
});

test("CLI batch: opt-in signals behave as in single mode", () => {
  const cfg = writeJson("optin.json", {
    contributorHistory: { enabled: true },
    repoConstraints: { forbiddenPaths: ["*.pem"] },
  });
  const first = writeJson("first.json", {
    ...cleanPr,
    contributorHistory: { priorPrs: 0, priorMergedPrs: 0 },
  });
  const key = writeJson("key.json", {
    title: "chore: rotate the signing key material",
    body: goodBody,
    files: [{ filename: "certs/key.pem", additions: 3, deletions: 0 }],
    contributorHistory: { priorPrs: 9, priorMergedPrs: 4 },
  });
  const r = run(["batch", first, key, "--config", cfg, "--format", "json"]);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  // Forbidden path alerts, so the key PR ranks first; first-pr is info
  // context on the other PR and does not raise its attention.
  assert.ok(parsed.results[0].id.endsWith("key.json"));
  assert.ok(
    parsed.results[0].analysis.signals.some(
      (s: { id: string }) => s.id === "forbidden-paths",
    ),
  );
  assert.ok(parsed.results[1].id.endsWith("first.json"));
  assert.equal(parsed.results[1].attention, "low");
  assert.ok(
    parsed.results[1].analysis.signals.some(
      (s: { id: string }) => s.id === "first-pr",
    ),
  );
});

test("CLI: --help documents batch; single mode still rejects extra files", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("batch <pr1.json>"), help.stdout);
  assert.ok(help.stdout.includes("NDJSON"), help.stdout);
  const extra = run([cleanFile, warnFile, "--no-config"]);
  assert.equal(extra.status, 2);
  assert.ok(extra.stderr.includes("batch"), extra.stderr);
});
