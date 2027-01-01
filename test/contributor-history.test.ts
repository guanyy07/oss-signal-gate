import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzePr, parseSignalGateYaml, renderCard, resolveConfig,
  ConfigError, type PullRequestInput, type PrFile,
} from "../src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const goodBody = "Fixes #12. Verified with npm test and a manual repro.";
const pr = (files: PrFile[], extra: Partial<PullRequestInput> = {}): PullRequestInput => ({
  title: "feat: update the thing properly",
  body: goodBody,
  files,
  ...extra,
});
const f = (filename: string, additions = 10, deletions = 0): PrFile =>
  ({ filename, additions, deletions });
const small = () => [f("src/a.ts"), f("test/a.test.ts", 20)];
const large = () =>
  Array.from({ length: 25 }, (_, i) => f(`src/f${i}.ts`)).concat(f("test/a.test.ts", 20));
const huge = () =>
  Array.from({ length: 60 }, (_, i) => f(`src/f${i}.ts`)).concat(f("test/a.test.ts", 20));
const on = { contributorHistory: { enabled: true } };
const ids = (p: PullRequestInput, cfg?: unknown) => analyzePr(p, cfg).signals.map((s) => s.id);
const sig = (p: PullRequestInput, cfg: unknown, id: string) =>
  analyzePr(p, cfg).signals.find((s) => s.id === id);

// ---------------------------------------------------------------- opt-in only

test("contributor history: absent/off config is byte-identical, data or not", () => {
  const shapes: PullRequestInput[] = [
    pr(small(), { contributorHistory: { priorPrs: 0, priorMergedPrs: 0, accountAgeDays: 3 } }),
    pr(large(), { contributorHistory: { priorPrs: 0, priorMergedPrs: 0 } }),
    pr(large()),
    pr([]),
  ];
  for (const shape of shapes) {
    const base = analyzePr(shape);
    for (const cfg of [undefined, {}, { contributorHistory: {} },
      { contributorHistory: { enabled: false } }]) {
      const got = analyzePr(shape, cfg);
      assert.equal(JSON.stringify(got), JSON.stringify(base));
      assert.equal(got.stats.contributorHistory, undefined);
      assert.equal(renderCard(shape, got), renderCard(shape, base));
    }
  }
});

test("contributor history: enabled but no usable data warns, never silently passes", () => {
  for (const history of [undefined, null, {}, { accountAgeDays: 900 },
    { priorPrs: Number.NaN }, { firstPr: "yes" }]) {
    const p = pr(small(), { contributorHistory: history as never });
    const a = analyzePr(p, on);
    const s = a.signals.find((x) => x.id === "contributor-history-unavailable");
    assert.ok(s, `expected unavailable warn for ${JSON.stringify(history)}`);
    assert.equal(s.severity, "warn");
    assert.match(s.detail, /not a pass/);
    assert.deepEqual(a.stats.contributorHistory, { missing: true });
  }
});

test("contributor history: unavailable warn does not nag bots or insiders", () => {
  for (const extra of [
    { user: { login: "dependabot[bot]", type: "Bot" } },
    { user: { login: "renovate-bot" } },
    { author_association: "OWNER" },
    { author_association: "MEMBER" },
    { author_association: "COLLABORATOR" },
  ]) {
    const a = analyzePr(pr(small(), extra), on);
    assert.ok(!a.signals.some((s) => s.id === "contributor-history-unavailable"),
      JSON.stringify(extra));
    // Stats still report the enabled-but-missing state factually.
    assert.deepEqual(a.stats.contributorHistory, { missing: true });
  }
});

// ------------------------------------------------------------------- first PR

test("first PR, small diff: info context only, attention stays low", () => {
  const p = pr(small(), { contributorHistory: { priorPrs: 0, priorMergedPrs: 0 } });
  const a = analyzePr(p, on);
  assert.deepEqual(ids(p, on), ["first-pr"]);
  assert.equal(a.signals[0].severity, "info");
  assert.match(a.signals[0].detail, /being new is not a negative signal/);
  assert.equal(a.attention, "low");
  assert.deepEqual(a.stats.contributorHistory,
    { priorPrs: 0, priorMergedPrs: 0, firstPr: true });
  assert.match(renderCard(p, a), /First PR from this author/);
});

test("first PR: account age is stated as a fact when supplied, omitted otherwise", () => {
  const withAge = sig(
    pr(small(), { contributorHistory: { priorPrs: 0, accountAgeDays: 12 } }),
    on, "first-pr");
  assert.match(withAge!.detail, /account is 12 day\(s\) old/);
  const without = sig(
    pr(small(), { contributorHistory: { priorPrs: 0 } }), on, "first-pr");
  assert.doesNotMatch(without!.detail, /account is/);
  // priorPrs 0 alone implies zero merged, even when not supplied.
  const a = analyzePr(pr(small(), { contributorHistory: { priorPrs: 0 } }), on);
  assert.deepEqual(a.stats.contributorHistory,
    { priorPrs: 0, priorMergedPrs: 0, firstPr: true });
});

test("first PR + large diff: combo is info, severity comes from size alone", () => {
  const p = pr(large(), { contributorHistory: { priorPrs: 0, priorMergedPrs: 0 } });
  const a = analyzePr(p, on);
  assert.deepEqual(ids(p, on), ["large-diff", "first-pr", "first-pr-large-diff"]);
  const combo = a.signals.find((s) => s.id === "first-pr-large-diff")!;
  assert.equal(combo.severity, "info");
  assert.match(combo.detail, /author's first PR here/);
  assert.match(combo.detail, /threshold: >20 files or >800 lines/);
  // One warn (large-diff) + infos = medium, exactly as without history.
  assert.equal(a.attention, "medium");
  assert.equal(analyzePr(p).attention, "medium");
});

test("first PR + huge diff: alert is the size signal's, combo stays info", () => {
  const p = pr(huge(), { contributorHistory: { firstPr: true } });
  const a = analyzePr(p, on);
  assert.ok(ids(p, on).includes("huge-diff"));
  assert.equal(sig(p, on, "first-pr-large-diff")!.severity, "info");
  assert.equal(a.attention, "high");
});

// ------------------------------------------------------------- prior history

test("prior PRs, none merged: no first-pr; combo only when the diff is large", () => {
  const history = { priorPrs: 3, priorMergedPrs: 0 };
  assert.deepEqual(ids(pr(small(), { contributorHistory: history }), on), []);
  const p = pr(large(), { contributorHistory: history });
  assert.deepEqual(ids(p, on), ["large-diff", "first-pr-large-diff"]);
  assert.match(sig(p, on, "first-pr-large-diff")!.detail,
    /3 prior PR\(s\) here, none merged/);
});

test("established contributor: no history signals, however large the diff", () => {
  for (const history of [{ priorPrs: 1, priorMergedPrs: 1 },
    { priorPrs: 40, priorMergedPrs: 35 }, { priorMergedPrs: 2 }]) {
    const p = pr(huge(), { contributorHistory: history });
    const got = ids(p, on);
    assert.ok(!got.includes("first-pr"), JSON.stringify(history));
    assert.ok(!got.includes("first-pr-large-diff"), JSON.stringify(history));
    assert.equal(analyzePr(p, on).stats.contributorHistory!.firstPr, false);
  }
});

test("unknown merged count is never guessed into a combo", () => {
  // Prior PRs exist but merged count not supplied: no combo, no first-pr.
  const p = pr(large(), { contributorHistory: { priorPrs: 5 } });
  assert.deepEqual(ids(p, on), ["large-diff"]);
  // firstPr: false with no counts says nothing about merged history.
  const q = pr(large(), { contributorHistory: { firstPr: false } });
  assert.deepEqual(ids(q, on), ["large-diff"]);
  // Merged count alone (0) is enough for the combo, without first-pr.
  const r = pr(large(), { contributorHistory: { priorMergedPrs: 0 } });
  assert.deepEqual(ids(r, on), ["large-diff", "first-pr-large-diff"]);
  assert.match(sig(r, on, "first-pr-large-diff")!.detail,
    /no merged PRs here before this one/);
});

test("counts are authoritative over the firstPr flag", () => {
  // Flag says first, counts say otherwise: counts win.
  const p = pr(small(), { contributorHistory: { firstPr: true, priorPrs: 2, priorMergedPrs: 1 } });
  assert.deepEqual(ids(p, on), []);
  // A merged PR on record disproves the flag even without a prior count.
  const q = pr(small(), { contributorHistory: { firstPr: true, priorMergedPrs: 1 } });
  assert.deepEqual(ids(q, on), []);
  // Flag alone still works for callers who only know that much.
  const r = pr(small(), { contributorHistory: { firstPr: true } });
  assert.deepEqual(ids(r, on), ["first-pr"]);
  assert.deepEqual(analyzePr(r, on).stats.contributorHistory,
    { priorMergedPrs: 0, firstPr: true });
});

// ----------------------------------------------------------------- boundaries

test("combo boundary is the large-diff boundary, exactly", () => {
  const history = { priorPrs: 0, priorMergedPrs: 0 };
  const atFiles = Array.from({ length: 20 }, (_, i) => f(`src/f${i}.ts`));
  assert.ok(!ids(pr(atFiles, { contributorHistory: history }), on)
    .includes("first-pr-large-diff"));
  const overFiles = Array.from({ length: 21 }, (_, i) => f(`src/f${i}.ts`));
  assert.ok(ids(pr(overFiles, { contributorHistory: history }), on)
    .includes("first-pr-large-diff"));
  const atLines = [f("src/a.ts", 800), f("test/a.test.ts", 0)];
  assert.ok(!ids(pr(atLines, { contributorHistory: history }), on)
    .includes("first-pr-large-diff"));
  const overLines = [f("src/a.ts", 801), f("test/a.test.ts", 0)];
  assert.ok(ids(pr(overLines, { contributorHistory: history }), on)
    .includes("first-pr-large-diff"));
});

test("combo follows per-path buckets, not the PR total", () => {
  const cfg = {
    contributorHistory: { enabled: true },
    pathThresholds: [{
      pattern: "docs/**", requireTests: false,
      thresholds: { large: { files: 100, lines: 5000 }, huge: { files: 200, lines: 10000 } },
    }],
  };
  const history = { priorPrs: 0, priorMergedPrs: 0 };
  // 25 docs files: over the global bar, under the docs bucket's — no combo.
  const docs = Array.from({ length: 25 }, (_, i) => f(`docs/p${i}.md`));
  assert.ok(!ids(pr(docs, { contributorHistory: history }), cfg)
    .includes("first-pr-large-diff"));
  // Same count under default rules: combo fires and names per-path judging.
  const code = Array.from({ length: 25 }, (_, i) => f(`src/f${i}.ts`));
  const combo = sig(pr(code, { contributorHistory: history }), cfg, "first-pr-large-diff");
  assert.ok(combo);
  assert.match(combo.detail, /per-path thresholds applied/);
});

test("malformed counts are clamped/floored, merged never above prior", () => {
  const a = analyzePr(pr(small(), {
    contributorHistory: { priorPrs: 2.9, priorMergedPrs: 99, accountAgeDays: -5 },
  }), on);
  assert.deepEqual(a.stats.contributorHistory,
    { priorPrs: 2, priorMergedPrs: 2, firstPr: false, accountAgeDays: 0 });
  const b = analyzePr(pr(small(), {
    contributorHistory: { priorPrs: -1, priorMergedPrs: Number.POSITIVE_INFINITY },
  }), on);
  assert.deepEqual(b.stats.contributorHistory,
    { priorPrs: 0, priorMergedPrs: 0, firstPr: true });
});

// ------------------------------------------------------- exemptions & toggles

test("bots and insiders get no history signals even with first-PR data", () => {
  const history = { priorPrs: 0, priorMergedPrs: 0 };
  for (const extra of [
    { user: { login: "dependabot[bot]", type: "Bot" } },
    { author_association: "OWNER" },
    { author_association: "MEMBER" },
    { author_association: "COLLABORATOR" },
  ]) {
    const got = ids(pr(large(), { contributorHistory: history, ...extra }), on);
    assert.ok(!got.includes("first-pr"), JSON.stringify(extra));
    assert.ok(!got.includes("first-pr-large-diff"), JSON.stringify(extra));
  }
  // CONTRIBUTOR (has contributed, maybe via commits) is not an insider
  // exemption: a first PR is still factual context.
  const got = ids(pr(small(), {
    contributorHistory: history, author_association: "CONTRIBUTOR",
  }), on);
  assert.deepEqual(got, ["first-pr"]);
});

test("each history signal can be disabled individually", () => {
  const p = pr(large(), { contributorHistory: { priorPrs: 0, priorMergedPrs: 0 } });
  for (const id of ["first-pr", "first-pr-large-diff"]) {
    const cfg = { contributorHistory: { enabled: true }, disableSignals: [id] };
    assert.ok(!ids(p, cfg).includes(id as never));
  }
  const cfg = {
    contributorHistory: { enabled: true },
    disableSignals: ["contributor-history-unavailable"],
  };
  assert.deepEqual(ids(pr(small()), cfg), []);
});

test("history does not change newcomer-friendly softening", () => {
  // Same PR, association-based softening on: enabling history may only
  // ADD the first-pr context signal, never alter the existing ones.
  const p = pr([f("src/a.ts")], {
    author_association: "FIRST_TIME_CONTRIBUTOR",
    contributorHistory: { priorPrs: 0, priorMergedPrs: 0 },
  });
  const without = analyzePr(p).signals;
  const withHistory = analyzePr(p, on).signals
    .filter((s) => s.id !== "first-pr");
  assert.deepEqual(withHistory, without);
});

// --------------------------------------------------------------------- config

test("contributorHistory config validation is strict", () => {
  assert.deepEqual(resolveConfig().contributorHistory, { enabled: false });
  assert.deepEqual(
    resolveConfig({ contributorHistory: { enabled: true } }).contributorHistory,
    { enabled: true });
  for (const bad of [
    { contributorHistory: true },
    { contributorHistory: { enabled: "yes" } },
    { contributorHistory: { enable: true } },
    { contributorHistory: { enabled: true, autoClose: true } },
    { contributorHistory: { minPriorMerged: 1 } },
  ]) {
    assert.throws(() => resolveConfig(bad), ConfigError, JSON.stringify(bad));
  }
  const yaml = parseSignalGateYaml("contributor_history:\n  enabled: true\n");
  assert.deepEqual(yaml.contributorHistory, { enabled: true });
});

// ------------------------------------------------------------------------ CLI

test("CLI: contributorHistory in PR JSON + config enabled emits first-pr", () => {
  const dir = mkdtempSync(join(tmpdir(), "osg-history-"));
  const input = join(dir, "pr.json");
  const config = join(dir, "config.json");
  writeFileSync(input, JSON.stringify({
    title: "feat: update the thing properly",
    body: goodBody,
    files: [{ filename: "src/a.ts", additions: 10, deletions: 0 },
      { filename: "test/a.test.ts", additions: 20, deletions: 0 }],
    contributorHistory: { priorPrs: 0, priorMergedPrs: 0, accountAgeDays: 400 },
  }));
  writeFileSync(config, JSON.stringify({ contributorHistory: { enabled: true } }));
  const r = spawnSync(process.execPath,
    [CLI, input, "--config", config, "--format", "json"],
    { encoding: "utf8", cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.ok(parsed.signals.some((s: { id: string }) => s.id === "first-pr"));
  assert.deepEqual(parsed.stats.contributorHistory,
    { priorPrs: 0, priorMergedPrs: 0, firstPr: true, accountAgeDays: 400 });

  // Without the config opt-in the same input is the old output.
  const off = spawnSync(process.execPath,
    [CLI, input, "--no-config", "--format", "json"],
    { encoding: "utf8", cwd: dir });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!JSON.parse(off.stdout).signals
    .some((s: { id: string }) => s.id === "first-pr"));
});

test("CLI: malformed contributorHistory input is exit 2, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "osg-history-bad-"));
  for (const history of [{ priorPrs: -1 }, { priorPrs: 1.5 },
    { firstPr: "yes" }, "first", [0, 0]]) {
    const input = join(dir, "pr.json");
    writeFileSync(input, JSON.stringify({
      title: "feat: update the thing properly",
      body: goodBody,
      files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
      contributorHistory: history,
    }));
    const r = spawnSync(process.execPath, [CLI, input, "--no-config"],
      { encoding: "utf8", cwd: dir });
    assert.equal(r.status, 2, JSON.stringify(history));
    assert.match(r.stderr, /contributorHistory/);
  }
});
