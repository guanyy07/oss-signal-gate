import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzePr,
  categorize,
  matchGlob,
  renderCard,
  resolveConfig,
  stripTemplate,
  ConfigError,
  DEFAULT_CONFIG,
} from "../src/index.js";

const goodBody = "Fixes #12. Verified with npm test and a manual repro.";
const ids = (pr: Parameters<typeof analyzePr>[0], cfg?: unknown) =>
  analyzePr(pr, cfg).signals.map((s) => s.id);

// --- original behaviour -----------------------------------------------------

test("clean small PR has low attention and no signals", () => {
  const a = analyzePr({
    title: "fix: parser edge case in empty input",
    body: goodBody,
    files: [
      { filename: "src/parse.ts", additions: 10, deletions: 2 },
      { filename: "test/parse.test.ts", additions: 20, deletions: 0 },
    ],
  });
  assert.equal(a.attention, "low");
  assert.deepEqual(a.signals, []);
});

test("code without tests + empty body raises attention", () => {
  const a = analyzePr({
    title: "update stuff",
    body: "",
    files: [{ filename: "src/a.ts", additions: 100, deletions: 50 }],
  });
  assert.ok(ids({ title: "x", body: "", files: [] }).length >= 0);
  const got = a.signals.map((s) => s.id);
  assert.ok(got.includes("code-without-tests"));
  assert.ok(got.includes("empty-description"));
  assert.ok(got.includes("vague-title"));
  assert.equal(a.attention, "high");
});

test("lockfiles do not trigger large-diff", () => {
  const a = analyzePr({
    title: "chore: bump dependencies for security",
    body: goodBody,
    files: [
      { filename: "package-lock.json", additions: 9000, deletions: 8000 },
      { filename: "package.json", additions: 2, deletions: 2 },
    ],
  });
  assert.ok(!a.signals.some((s) => s.id.includes("diff")));
  assert.equal(a.stats.countedFiles, 1);
  assert.equal(a.stats.generatedFiles, 1);
});

test("huge diff alerts and suppresses large-diff; docs-only fix is info only", () => {
  const files = Array.from({ length: 60 }, (_, i) => ({
    filename: `src/f${i}.ts`,
    additions: 10,
    deletions: 0,
  }));
  const a = analyzePr({ title: "big refactor of the whole module", body: goodBody, files });
  assert.ok(a.signals.some((s) => s.id === "huge-diff" && s.severity === "alert"));
  assert.ok(!a.signals.some((s) => s.id === "large-diff"));
  const b = analyzePr({
    title: "fix: typo in install docs",
    body: goodBody,
    files: [{ filename: "README.md", additions: 1, deletions: 1 }],
  });
  assert.deepEqual(b.signals.map((s) => s.id), ["docs-only-fix"]);
  assert.equal(b.attention, "low");
});

test("categorize and card rendering", () => {
  assert.equal(categorize("src/a.test.ts"), "test");
  assert.equal(categorize("docs/guide.md"), "docs");
  assert.equal(categorize("src/a.ts"), "code");
  const pr = {
    title: "fix: something specific here",
    body: goodBody,
    files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
  };
  assert.ok(renderCard(pr, analyzePr(pr)).includes("oss-signal-gate"));
});

// --- boundaries -------------------------------------------------------------

test("empty files and null body do not crash", () => {
  const a = analyzePr({ title: "docs: clarify the setup guide", body: null, files: [] });
  assert.equal(a.stats.countedFiles, 0);
  assert.ok(a.signals.some((s) => s.id === "empty-description"));
  assert.ok(!a.signals.some((s) => s.id.includes("diff")));
  assert.ok(!a.signals.some((s) => s.id === "tests-only"));
});

test("untouched PR template counts as empty description", () => {
  const body = "## Description\n<!-- Describe your change and how you tested it -->\n## Checklist\n- [ ]\n- [ ]";
  assert.equal(stripTemplate(body), "");
  const got = ids({
    title: "feat: add export to CSV format",
    body,
    files: [
      { filename: "src/export.ts", additions: 30, deletions: 0 },
      { filename: "src/export.test.ts", additions: 10, deletions: 0 },
    ],
  });
  assert.deepEqual(got, ["empty-description"]);
});

test("bot PRs skip title/description nagging but keep size signals", () => {
  const files = Array.from({ length: 30 }, (_, i) => ({
    filename: `src/f${i}.ts`,
    additions: 5,
    deletions: 5,
  }));
  const got = ids({
    title: "bump lodash",
    body: "",
    files,
    user: { login: "dependabot[bot]", type: "Bot" },
  });
  assert.ok(got.includes("large-diff"));
  assert.ok(!got.includes("empty-description"));
  assert.ok(!got.includes("vague-title"));
});

test("files-truncated fires when changed_files exceeds listed files", () => {
  const got = ids({
    title: "feat: regenerate all the fixtures",
    body: goodBody,
    changed_files: 3500,
    files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
  });
  assert.ok(got.includes("files-truncated"));
});

// --- new signals ------------------------------------------------------------

test("vague-title: generic/short titles, with exemptions", () => {
  const base = { body: goodBody, files: [{ filename: "README.md", additions: 1, deletions: 1 }] };
  assert.ok(ids({ ...base, title: "update" }).includes("vague-title"));
  assert.ok(ids({ ...base, title: "fix stuff" }).includes("vague-title"));
  assert.ok(ids({ ...base, title: "wip" }).includes("vague-title"));
  assert.ok(!ids({ ...base, title: "Fix #123" }).includes("vague-title"));
  assert.ok(!ids({ ...base, title: "v1.4.2" }).includes("vague-title"));
  assert.ok(!ids({ ...base, title: "fix(parser): handle empty input" }).includes("vague-title"));
  // minTitleLength is configurable
  assert.ok(!ids({ ...base, title: "tidy" }, { minTitleLength: 3 }).includes("vague-title"));
});

test("tests-only is info and excludes code-without-tests", () => {
  const a = analyzePr({
    title: "test: add regression tests for parser",
    body: goodBody,
    files: [{ filename: "test/parse.test.ts", additions: 50, deletions: 0 }],
  });
  assert.deepEqual(a.signals.map((s) => s.id), ["tests-only"]);
  assert.equal(a.signals[0].severity, "info");
  assert.equal(a.attention, "low");
});

test("ci-workflow-changed warns and names the files", () => {
  const a = analyzePr({
    title: "ci: cache dependencies between runs",
    body: goodBody,
    files: [{ filename: ".github/workflows/ci.yml", additions: 5, deletions: 2 }],
  });
  const s = a.signals.find((x) => x.id === "ci-workflow-changed");
  assert.ok(s && s.severity === "warn" && s.detail.includes(".github/workflows/ci.yml"));
  assert.ok(
    ids({
      title: "ci: update the pipeline definition",
      body: goodBody,
      files: [{ filename: ".gitlab-ci.yml", additions: 1, deletions: 1 }],
    }).includes("ci-workflow-changed"),
  );
});

test("binary-files: media is info, executables/archives warn", () => {
  const base = { title: "docs: add architecture diagram image", body: goodBody };
  const media = analyzePr({ ...base, files: [{ filename: "docs/arch.png", additions: 0, deletions: 0 }] });
  assert.equal(media.signals.find((s) => s.id === "binary-files")?.severity, "info");
  const exe = analyzePr({ ...base, files: [{ filename: "tools/helper.exe", additions: 0, deletions: 0 }] });
  assert.equal(exe.signals.find((s) => s.id === "binary-files")?.severity, "warn");
  assert.equal(exe.stats.binaryFiles, 1);
});

test("generated-heavy needs both share and floor", () => {
  const heavy = analyzePr({
    title: "chore: update snapshot fixtures en masse",
    body: goodBody,
    files: [
      { filename: "test/__snapshots__/a.snap", additions: 900, deletions: 100 },
      { filename: "src/a.ts", additions: 5, deletions: 5 },
      { filename: "src/a.test.ts", additions: 5, deletions: 0 },
    ],
  });
  assert.ok(heavy.signals.some((s) => s.id === "generated-heavy"));
  // Same share but tiny absolute size: no signal.
  const tiny = analyzePr({
    title: "chore: update one snapshot fixture",
    body: goodBody,
    files: [
      { filename: "test/__snapshots__/a.snap", additions: 40, deletions: 0 },
      { filename: "src/a.ts", additions: 1, deletions: 0 },
      { filename: "src/a.test.ts", additions: 1, deletions: 0 },
    ],
  });
  assert.ok(!tiny.signals.some((s) => s.id === "generated-heavy"));
});

test("heavy-deletions needs floor and ratio, and stays info", () => {
  const a = analyzePr({
    title: "refactor: remove the deprecated v1 API",
    body: goodBody,
    files: [
      { filename: "src/legacy.ts", additions: 10, deletions: 900 },
      { filename: "src/legacy.test.ts", additions: 0, deletions: 50 },
    ],
  });
  const s = a.signals.find((x) => x.id === "heavy-deletions");
  assert.ok(s && s.severity === "info");
  const small = analyzePr({
    title: "refactor: remove a small helper function",
    body: goodBody,
    files: [
      { filename: "src/a.ts", additions: 1, deletions: 40 },
      { filename: "src/a.test.ts", additions: 1, deletions: 0 },
    ],
  });
  assert.ok(!small.signals.some((x) => x.id === "heavy-deletions"));
});

// --- config -----------------------------------------------------------------

test("resolveConfig: defaults, partial merge, strict validation", () => {
  assert.deepEqual(resolveConfig(), DEFAULT_CONFIG);
  const partial = resolveConfig({ thresholds: { huge: { files: 100 } } });
  assert.equal(partial.thresholds.huge.files, 100);
  assert.equal(partial.thresholds.huge.lines, DEFAULT_CONFIG.thresholds.huge.lines);
  assert.equal(partial.thresholds.large.files, DEFAULT_CONFIG.thresholds.large.files);

  assert.throws(() => resolveConfig({ disabelSignals: [] }), ConfigError); // typo key
  assert.throws(() => resolveConfig({ disableSignals: ["nope"] }), ConfigError);
  assert.throws(() => resolveConfig({ thresholds: { large: { files: 60 } } }), ConfigError); // large >= huge
  assert.throws(() => resolveConfig({ thresholds: { large: { lines: -1 } } }), ConfigError);
  assert.throws(() => resolveConfig({ thresholds: { large: { lines: 1.5 } } }), ConfigError);
  assert.throws(() => resolveConfig({ ignorePaths: "dist/**" }), ConfigError);
  assert.throws(() => resolveConfig({ requireTests: "yes" }), ConfigError);
  assert.throws(() => resolveConfig("nope"), ConfigError);
});

test("config thresholds change size signals", () => {
  const pr = {
    title: "feat: a moderately sized feature here",
    body: goodBody,
    files: Array.from({ length: 10 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      additions: 10,
      deletions: 0,
    })),
  };
  assert.ok(!ids(pr).includes("large-diff"));
  assert.ok(ids(pr, { thresholds: { large: { files: 5, lines: 100 } } }).includes("large-diff"));
});

test("disableSignals suppresses only the listed signals", () => {
  const pr = {
    title: "update stuff",
    body: "",
    files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
  };
  const got = ids(pr, { disableSignals: ["empty-description", "vague-title"] });
  assert.ok(!got.includes("empty-description"));
  assert.ok(!got.includes("vague-title"));
  assert.ok(got.includes("code-without-tests"));
});

test("requireTests=false disables code-without-tests", () => {
  const pr = {
    title: "feat: add a thing without any tests",
    body: goodBody,
    files: [{ filename: "src/a.ts", additions: 10, deletions: 0 }],
  };
  assert.ok(ids(pr).includes("code-without-tests"));
  assert.ok(!ids(pr, { requireTests: false }).includes("code-without-tests"));
});

test("ignorePaths excludes files from stats and file-based signals", () => {
  const pr = {
    title: "chore: rebuild the bundled output files",
    body: goodBody,
    files: [
      ...Array.from({ length: 40 }, (_, i) => ({
        filename: `dist/f${i}.js`,
        additions: 100,
        deletions: 0,
      })),
      { filename: "src/a.ts", additions: 5, deletions: 1 },
      { filename: "src/a.test.ts", additions: 5, deletions: 0 },
    ],
  };
  assert.ok(ids(pr).includes("huge-diff"));
  const a = analyzePr(pr, { ignorePaths: ["dist/**"] });
  assert.ok(!a.signals.some((s) => s.id.includes("diff")));
  assert.equal(a.stats.ignoredFiles, 40);
  assert.equal(a.stats.countedFiles, 2);
});

test("matchGlob semantics", () => {
  assert.ok(matchGlob("dist/**", "dist/a/b.js"));
  assert.ok(matchGlob("**/*.snap", "test/x/y.snap"));
  assert.ok(matchGlob("**/*.snap", "y.snap"));
  assert.ok(matchGlob("*.snap", "test/y.snap")); // no slash -> basename
  assert.ok(matchGlob("src/*.ts", "src/a.ts"));
  assert.ok(!matchGlob("src/*.ts", "src/deep/a.ts"));
  assert.ok(matchGlob(".github/**", ".github/workflows/ci.yml")); // dotfiles match
  assert.ok(matchGlob("docs/", "docs/guide.md"));
  assert.ok(!matchGlob("dist/**", "src/dist.js"));
});
