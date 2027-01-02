import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzePr, parseSignalGateYaml, resolveConfig,
  ConfigError, type PullRequestInput, type PrFile,
} from "../src/index.js";

const goodBody = "Fixes #12. Verified with npm test and a manual repro.";
const pr = (files: PrFile[], extra: Partial<PullRequestInput> = {}): PullRequestInput => ({
  title: "fix(parser): handle empty input gracefully",
  body: goodBody,
  files,
  ...extra,
});
const f = (filename: string, additions = 10, deletions = 0, status?: string): PrFile =>
  ({ filename, additions, deletions, ...(status ? { status } : {}) });
const ids = (p: PullRequestInput, cfg?: unknown) => analyzePr(p, cfg).signals.map((s) => s.id);
const sig = (p: PullRequestInput, id: string, cfg?: unknown) =>
  analyzePr(p, cfg).signals.find((s) => s.id === id);

// The shape this exists for: code changes, the tests covering it are
// deleted, and the PR used to read as clean ("tests touched").
test("code change + deleted test file warns (was: low, no signals)", () => {
  const p = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 0, 120, "removed"),
  ]);
  const a = analyzePr(p);
  assert.equal(sig(p, "tests-removed")?.severity, "warn");
  assert.match(sig(p, "tests-removed")!.detail, /test\/parser\.test\.ts/);
  assert.match(sig(p, "tests-removed")!.detail, /Net test change is -120/);
  // Subsumes code-without-tests: one warn stating the precise fact,
  // not two warns for the same thing.
  assert.ok(!ids(p).includes("code-without-tests"));
  assert.equal(a.attention, "medium");
});

test("gutted test file (survives in name only) warns, with or without status", () => {
  for (const status of ["modified", undefined]) {
    const p = pr([
      f("src/parser.ts", 18, 6, "modified"),
      f("test/parser.test.ts", 1, 180, status),
    ]);
    assert.equal(sig(p, "tests-removed")?.severity, "warn", `status=${status}`);
    assert.match(sig(p, "tests-removed")!.detail, /gutted/);
  }
});

test("feature removal (code and its tests deleted) is info, not warn", () => {
  const p = pr([
    f("src/legacy.ts", 0, 300, "removed"),
    f("test/legacy.test.ts", 0, 120, "removed"),
  ]);
  assert.equal(sig(p, "tests-removed")?.severity, "info");
  assert.match(sig(p, "tests-removed")!.detail, /feature removal/);
  assert.equal(analyzePr(p).attention, "low");
});

test("moving / replacing tests offsets its own deletions: no signal", () => {
  // Delete + re-add elsewhere (rename detection missed it).
  const moved = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/old/parser.test.ts", 0, 120, "removed"),
    f("test/parser.test.ts", 118, 0, "added"),
  ]);
  assert.ok(!ids(moved).includes("tests-removed"));
  // Framework migration shape: old suite out, comparable new suite in.
  const migrated = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 0, 200, "removed"),
    f("test/parser.spec.ts", 190, 0, "added"),
  ]);
  assert.ok(!ids(migrated).includes("tests-removed"));
  // Test refactor: heavy churn in one file, additions keep pace.
  const refactored = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 170, 180, "modified"),
  ]);
  assert.ok(!ids(refactored).includes("tests-removed"));
});

test("below the net-loss threshold stays quiet; many small deletions aggregate", () => {
  const small = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 20, 0, "modified"),
    f("test/obsolete.test.ts", 0, 30, "removed"),
  ]);
  assert.ok(!ids(small).includes("tests-removed"));
  const many = pr([
    f("src/parser.ts", 18, 6, "modified"),
    ...Array.from({ length: 6 }, (_, i) => f(`test/part${i}.test.ts`, 0, 15, "removed")),
  ]);
  assert.equal(sig(many, "tests-removed")?.severity, "warn");
  assert.match(sig(many, "tests-removed")!.detail, /6 test file\(s\) deleted/);
});

test("gutting spread across many test files aggregates like deletions do", () => {
  // The threshold is on net test-line loss, so spreading the same loss
  // over several files must not evade it: 6 x -25 surviving test files
  // lose exactly as much coverage as one -150 file (or six deleted
  // -25 files, which already aggregate). This used to read as a clean,
  // low-attention card — the shrunk files even counted as "tests
  // touched" for code-without-tests.
  const spread = pr([
    f("src/parser.ts", 18, 6, "modified"),
    ...Array.from({ length: 6 }, (_, i) => f(`test/part${i}.test.ts`, 0, 25, "modified")),
  ]);
  const a = analyzePr(spread);
  assert.equal(sig(spread, "tests-removed")?.severity, "warn");
  assert.match(sig(spread, "tests-removed")!.detail, /6 test file\(s\) gutted or shrunk/);
  assert.match(sig(spread, "tests-removed")!.detail, /Net test change is -150/);
  assert.ok(!ids(spread).includes("code-without-tests"));
  assert.equal(a.attention, "medium");

  // Controls: the same spread below the net-loss threshold stays
  // quiet, added tests offset spread shrinkage just as they offset
  // deletions, and per-file refactors (additions keeping pace) are
  // not gutting however large the churn.
  const belowThreshold = pr([
    f("src/parser.ts", 18, 6, "modified"),
    ...Array.from({ length: 6 }, (_, i) => f(`test/part${i}.test.ts`, 0, 5, "modified")),
  ]);
  assert.ok(!ids(belowThreshold).includes("tests-removed"));
  const offset = pr([
    f("src/parser.ts", 18, 6, "modified"),
    ...Array.from({ length: 6 }, (_, i) => f(`test/part${i}.test.ts`, 0, 25, "modified")),
    f("test/new-suite.test.ts", 120, 0, "added"),
  ]);
  assert.ok(!ids(offset).includes("tests-removed"));
  const refactored = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/a.test.ts", 40, 100, "modified"),
    f("test/b.test.ts", 40, 100, "modified"),
  ]);
  assert.ok(!ids(refactored).includes("tests-removed"));
});

test("fixture/testdata churn is not test removal", () => {
  const p = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 20, 0, "modified"),
    f("test/fixtures/golden.json", 0, 400, "removed"),
    f("testdata/expected.txt", 0, 200, "removed"),
  ]);
  assert.ok(!ids(p).includes("tests-removed"));
});

test("deleted tests no longer satisfy code-without-tests or verification", () => {
  // Small deletion, below tests-removed threshold: the plain signal
  // fires instead of the deleted file counting as "tests touched".
  const p = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/obsolete.test.ts", 0, 20, "removed"),
  ]);
  assert.ok(ids(p).includes("code-without-tests"));
  assert.ok(!ids(p).includes("tests-removed"));
  // No verification note in body + only deleted tests: not verified.
  const noNote = pr(
    [f("src/parser.ts", 18, 6, "modified"), f("test/obsolete.test.ts", 0, 20, "removed")],
    { body: "Changes the parser to handle the empty-input case from #12 differently now." },
  );
  assert.ok(ids(noNote).includes("no-verification"));
});

test("tests-only does not call a test deletion a quick review", () => {
  const p = pr([f("test/legacy.test.ts", 0, 120, "removed")]);
  assert.ok(ids(p).includes("tests-removed"));
  assert.ok(!ids(p).includes("tests-only"));
  const added = pr([f("test/new.test.ts", 120, 0, "added")]);
  assert.ok(ids(added).includes("tests-only"));
});

test("newcomer softens to info; bots still get the risk signal", () => {
  const files = [f("src/parser.ts", 18, 6, "modified"), f("test/parser.test.ts", 0, 120, "removed")];
  const newcomer = pr(files, { author_association: "FIRST_TIME_CONTRIBUTOR" });
  assert.equal(sig(newcomer, "tests-removed")?.severity, "info");
  const bot = pr(files, { user: { login: "dependabot[bot]", type: "Bot" } });
  assert.equal(sig(bot, "tests-removed")?.severity, "warn");
});

test("disableSignals turns it off and code-without-tests returns", () => {
  const p = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 0, 120, "removed"),
  ]);
  const got = ids(p, { disableSignals: ["tests-removed"] });
  assert.ok(!got.includes("tests-removed"));
  assert.ok(got.includes("code-without-tests"));
});

test("test file renamed out of the test path and gutted warns like a deletion", () => {
  // The rename spelling of a test deletion used to escape entirely:
  // judging only the new path, test/parser.test.ts -> src/parser.check.ts
  // (+1/-200) left the counted test files, so the same loss that warns
  // as delete + re-add read as a clean, low-attention card — a token
  // surviving test even suppressed code-without-tests. An edited
  // rename reports its deletions, so the line threshold applies to
  // them exactly as deleting the test file would.
  const renamedOut: PrFile = {
    filename: "src/parser.check.ts",
    previous_filename: "test/parser.test.ts",
    additions: 1, deletions: 200, status: "renamed",
  };
  const p = pr([
    f("src/parser.ts", 20, 2, "modified"),
    renamedOut,
    f("test/other.test.ts", 5, 0, "added"),
  ]);
  const a = analyzePr(p);
  assert.equal(sig(p, "tests-removed")?.severity, "warn");
  assert.match(sig(p, "tests-removed")!.detail, /renamed out of the test path/);
  assert.match(sig(p, "tests-removed")!.detail, /test\/parser\.test\.ts → src\/parser\.check\.ts/);
  assert.match(sig(p, "tests-removed")!.detail, /Net test change is -195/);
  assert.equal(a.attention, "medium");

  // Additions in the non-test destination do not offset the loss:
  // converting a 200-line test file into a 200-line helper module is
  // still 200 test lines gone, as delete + add would read.
  const converted = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, additions: 200 },
  ]);
  assert.equal(sig(converted, "tests-removed")?.severity, "warn");
  assert.match(sig(converted, "tests-removed")!.detail, /Net test change is -200/);

  // Renaming onto a generated path does not hide it either (the file
  // leaves the counted set, but the old test path is still judged).
  const toVendor = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, filename: "vendor/parser.ts" },
  ]);
  assert.equal(sig(toVendor, "tests-removed")?.severity, "warn");

  // Controls. A pure rename reports no deletions, so no line threshold
  // can apply (known limitation; code-without-tests still fires).
  const pure = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, additions: 0, deletions: 0 },
  ]);
  assert.ok(!ids(pure).includes("tests-removed"));
  assert.ok(ids(pure).includes("code-without-tests"));
  // A rename that stays a test file is judged as gutted, once — never
  // double-counted as renamed out as well.
  const withinTests = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, filename: "test/parser.spec.ts", deletions: 180 },
  ]);
  assert.equal(sig(withinTests, "tests-removed")?.severity, "warn");
  assert.match(sig(withinTests, "tests-removed")!.detail, /gutted or shrunk/);
  assert.doesNotMatch(sig(withinTests, "tests-removed")!.detail, /renamed out/);
  assert.match(sig(withinTests, "tests-removed")!.detail, /Net test change is -179/);
  // Added test lines still offset a rename-out loss, like a deletion.
  const offset = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, deletions: 60 },
    f("test/new-suite.test.ts", 55, 0, "added"),
  ]);
  assert.ok(!ids(offset).includes("tests-removed"));
  // Fixture/testdata renamed out is still fixture churn, not coverage.
  const fixture = pr([
    f("src/parser.ts", 20, 2, "modified"),
    {
      filename: "src/golden.json",
      previous_filename: "test/fixtures/golden.json",
      additions: 1, deletions: 200, status: "renamed",
    },
    f("test/parser.test.ts", 20, 0, "modified"),
  ]);
  assert.ok(!ids(fixture).includes("tests-removed"));
  // A snapshot renamed out is snapshot churn, not lost coverage.
  const snapshot = pr([
    f("src/parser.ts", 20, 2, "modified"),
    {
      filename: "src/parser.snap",
      previous_filename: "test/__snapshots__/parser.test.ts.snap",
      additions: 1, deletions: 200, status: "renamed",
    },
    f("test/parser.test.ts", 20, 0, "modified"),
  ]);
  assert.ok(!ids(snapshot).includes("tests-removed"));
  // A copy leaves the original test file in place: no removal.
  const copied = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, status: "copied" },
    f("test/other.test.ts", 5, 0, "added"),
  ]);
  assert.ok(!ids(copied).includes("tests-removed"));
  // ignorePaths still wins over both ends of the rename.
  const ignored = pr([
    f("src/parser.ts", 20, 2, "modified"),
    { ...renamedOut, filename: "archive/parser.check.ts" },
    f("test/other.test.ts", 5, 0, "added"),
  ]);
  assert.ok(!ids(ignored, { ignorePaths: ["archive/**"] }).includes("tests-removed"));
});

test("thresholds.testsRemoved.minLines is configurable and validated", () => {
  const p = pr([
    f("src/parser.ts", 18, 6, "modified"),
    f("test/parser.test.ts", 0, 120, "removed"),
  ]);
  assert.ok(!ids(p, { thresholds: { testsRemoved: { minLines: 200 } } })
    .includes("tests-removed"));
  assert.equal(resolveConfig().thresholds.testsRemoved.minLines, 50);
  assert.equal(
    parseSignalGateYaml("thresholds:\n  tests_removed: { min_lines: 10 }\n")
      .thresholds.testsRemoved.minLines,
    10,
  );
  for (const bad of [
    { thresholds: { testsRemoved: { minLines: 0 } } },
    { thresholds: { testsRemoved: { minLines: 1.5 } } },
    { thresholds: { testsRemoved: { lines: 10 } } },
    { thresholds: { testsRemoved: 10 } },
  ]) assert.throws(() => resolveConfig(bad), ConfigError, JSON.stringify(bad));
});
