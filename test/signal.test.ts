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

test("ignorePaths patterns are normalized and validated like the other glob lists", () => {
  // ignorePaths was the one glob list that skipped the strict
  // normalization pathThresholds/repoConstraints get, so spellings a
  // maintainer plausibly writes ("./dist/**" from a gitignore habit,
  // Windows separators, stray spaces) silently matched nothing and the
  // PR still read as a huge untested diff — a dead rule, no error.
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
  for (const pattern of ["./dist/**", "dist\\**", " dist/** ", "dist/"]) {
    const a = analyzePr(pr, { ignorePaths: [pattern] });
    assert.equal(a.stats.ignoredFiles, 40, pattern);
    assert.ok(!a.signals.some((s) => s.id.includes("diff")), pattern);
  }
  assert.deepEqual(
    resolveConfig({ ignorePaths: ["./dist/", "build\\**"] }).ignorePaths,
    ["dist/**", "build/**"],
  );
  // Forms the dialect cannot express are config errors, not dead rules:
  // gitignore-style negation/anchoring, character classes, brace
  // expansion, "***", empty segments, and ".." segments.
  for (const pattern of [
    "/dist/**", "!dist/**", "dist/[a-z]*.js", "{dist,build}/**",
    "dist/***", "dist//**", "../dist/**", "dist/./**", "  ",
  ])
    assert.throws(() => resolveConfig({ ignorePaths: [pattern] }), ConfigError, pattern);
  assert.throws(() => resolveConfig({ ignorePaths: [42] }), ConfigError);
  // File paths are normalized for matching too (library/Windows
  // callers), same as per-path and repo-constraint matching.
  const windowsy = analyzePr({
    title: "chore: rebuild the bundled output files",
    body: goodBody,
    files: [
      { filename: "./dist/a.js", additions: 900, deletions: 0 },
      { filename: "dist\\b.js", additions: 900, deletions: 0 },
      { filename: "src/a.ts", additions: 5, deletions: 1 },
      { filename: "src/a.test.ts", additions: 5, deletions: 0 },
    ],
  }, { ignorePaths: ["dist/**"] });
  assert.equal(windowsy.stats.ignoredFiles, 2);
  assert.ok(!windowsy.signals.some((s) => s.id.includes("diff")));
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

// --- v1.0.0: real-corpus regressions ---------------------------------------
// Fixture: real PR metadata from express/flask/cli/vite/django/node
// (29 merged + 18 closed-unmerged evaluated 2026-12-31; see fixture _about).

import { readFileSync } from "node:fs";

test("real PR corpus: expected signals present/absent", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../../test/fixtures/real-prs.json", import.meta.url), "utf8"),
  ) as {
    cases: {
      source: string;
      note: string;
      expectPresent: string[];
      expectAbsent: string[];
      pr: Parameters<typeof analyzePr>[0];
    }[];
  };
  assert.ok(fixture.cases.length >= 30);
  for (const c of fixture.cases) {
    const got = analyzePr(c.pr).signals.map((s) => s.id);
    for (const id of c.expectPresent)
      assert.ok(got.includes(id as never), `${c.source}: expected ${id}, got [${got}] (${c.note})`);
    for (const id of c.expectAbsent)
      assert.ok(!got.includes(id as never), `${c.source}: unexpected ${id}, got [${got}] (${c.note})`);
  }
});

test("categorize: real-world layouts across ecosystems", () => {
  const table: [string, string][] = [
    ["src/test_signal_parser.py", "test"],
    ["tests/conftest.py", "test"],
    ["java/src/test/java/com/acme/SignalEngineTest.java", "test"],
    ["spec/models/signal_spec.rb", "test"],
    ["internal/engine/testdata/golden.json", "test"],
    ["e2e/flow.spec.ts", "test"],
    ["README", "docs"],
    ["CHANGELOG", "docs"],
    ["docs/architecture.adoc", "docs"],
    ["LICENSE", "legal"],
    ["LICENSE-MIT", "legal"],
    ["go.mod", "deps"],
    ["go.work", "deps"],
    ["Gemfile", "deps"],
    ["requirements-dev.txt", "deps"],
    // A requirements manifest is deps even when its name is test-shaped
    // (home-assistant/core#200787 read as "tests-only" before this):
    ["requirements_test.txt", "deps"],
    ["test-requirements.txt", "deps"],
    ["build.gradle", "deps"],
    ["build.gradle.kts", "deps"],
    // Other Gradle build scripts and wrappers are infra, not code
    // (godotengine/godot#126804 warned code-without-tests on config.gradle):
    ["platform/android/java/app/config.gradle", "infra"],
    ["settings.gradle.kts", "infra"],
    ["gradlew", "infra"],
    ["mvnw.cmd", "infra"],
    // Extensionless repo-governance files are infra, not product code:
    ["Jenkinsfile", "infra"],
    ["services/api/Jenkinsfile", "infra"],
    ["CODEOWNERS", "infra"],
    [".github/CODEOWNERS", "infra"],
    ["docs/CODEOWNERS", "infra"],
    ["package.json", "deps"],
    ["Makefile", "infra"],
    ["Dockerfile", "infra"],
    ["CMakeLists.txt", "infra"],
    [".gitignore", "infra"],
    ["packages/vite/client.d.ts", "types"],
    ["src/stubs.pyi", "types"],
    ["vite.config.ts", "config"],
    // Prose about tests is docs, not a test; fixture prose is test data:
    ["docs/parser.test.md", "docs"],
    ["test/README.md", "docs"],
    ["e2e/README.md", "docs"],
    ["tests/fixtures/expected.md", "test"],
    ["internal/engine/testdata/golden.md", "test"],
    ["test/expected.txt", "test"],
    ["LICENSE.md", "legal"],
    // Tricky non-matches must stay code:
    ["src/testutils.py", "code"],
    ["src/contest.py", "code"],
    ["web/latest.js", "code"],
    ["src/license_check.go", "code"],
    ["src/readme_parser.py", "code"],
  ];
  for (const [file, want] of table) assert.equal(categorize(file), want, file);
});

test("code + test-shaped docs still warns code-without-tests; fixture prose counts as test data", () => {
  const base = {
    title: "feat: add a streaming parser mode",
    body: "Adds the streaming mode. Fixes #12.",
  };
  const docsOnly = analyzePr({
    ...base,
    files: [
      { filename: "src/parser.ts", additions: 40, deletions: 0 },
      { filename: "docs/parser.test.md", additions: 10, deletions: 0 },
      { filename: "test/README.md", additions: 3, deletions: 0 },
    ],
  });
  assert.ok(docsOnly.signals.some((s) => s.id === "code-without-tests"));
  assert.equal(docsOnly.stats.categories.docs, 2);
  assert.equal(docsOnly.stats.categories.test, undefined);
  // Golden-output prose under fixtures/ is test data, so it satisfies
  // the tests-touched check like any other fixture change.
  const fixture = analyzePr({
    ...base,
    files: [
      { filename: "src/parser.ts", additions: 40, deletions: 0 },
      { filename: "tests/fixtures/expected.md", additions: 10, deletions: 0 },
    ],
  });
  assert.ok(!fixture.signals.some((s) => s.id === "code-without-tests"));
});

test("Jenkinsfile / CODEOWNERS are infra: no code-without-tests double-warn", () => {
  const base = {
    title: "ci: tune the pipeline stages",
    body: "Adjusts stages. Fixes #12, verified in CI.",
  };
  // Every other CI file is config by extension; the extensionless
  // Jenkinsfile used to categorize as code, so a pipeline-only PR
  // double-warned (ci-workflow-changed + code-without-tests) and read
  // as high attention.
  const jenkins = analyzePr({
    ...base,
    files: [{ filename: "Jenkinsfile", additions: 10, deletions: 2, status: "modified" }],
  });
  assert.deepEqual(jenkins.signals.map((s) => s.id), ["ci-workflow-changed"]);
  assert.equal(jenkins.attention, "medium");
  // A CODEOWNERS-only PR is governance config, not untested code.
  const owners = analyzePr({
    ...base,
    files: [{ filename: ".github/CODEOWNERS", additions: 3, deletions: 1, status: "modified" }],
  });
  assert.deepEqual(owners.signals, []);
  assert.equal(owners.attention, "low");
  // Control: real code alongside either still demands tests — infra
  // files neither satisfy nor suppress the check.
  const withCode = analyzePr({
    ...base,
    files: [
      { filename: "src/parser.ts", additions: 40, deletions: 0, status: "modified" },
      { filename: "Jenkinsfile", additions: 10, deletions: 2, status: "modified" },
      { filename: "CODEOWNERS", additions: 1, deletions: 0, status: "modified" },
    ],
  });
  assert.ok(withCode.signals.some((s) => s.id === "code-without-tests"));
});

test("deps-changed: human manifest change is info, bot bump is silent", () => {
  const human = analyzePr({
    title: "feat: add a new HTTP client library",
    body: goodBody,
    files: [{ filename: "package.json", additions: 1, deletions: 0 }],
  });
  const s = human.signals.find((x) => x.id === "deps-changed");
  assert.ok(s && s.severity === "info");
  assert.ok(!human.signals.some((x) => x.id === "code-without-tests"));
  const bot = analyzePr({
    title: "chore(deps): bump lodash from 4.17.20 to 4.17.21",
    body: "",
    user: { login: "dependabot[bot]", type: "Bot" },
    files: [
      { filename: "go.mod", additions: 1, deletions: 1 },
      { filename: "go.sum", additions: 2, deletions: 2 },
    ],
  });
  assert.deepEqual(bot.signals, []);
});

test("real-corpus false positives: go.work.sum, gradle scripts, docs-only empty body", () => {
  // kubernetes/kubernetes#136246: vendor bump whose only counted "code"
  // was go.work.sum — generated like go.sum, so no test demand.
  const vendor = analyzePr({
    title: "Update vendored dependencies: cadvisor, containerd",
    body: goodBody,
    files: [
      { filename: "go.mod", additions: 4, deletions: 4 },
      { filename: "go.sum", additions: 13, deletions: 16 },
      { filename: "go.work.sum", additions: 2, deletions: 5 },
      { filename: "vendor/example.com/lib/lib.go", additions: 200, deletions: 20 },
    ],
  });
  assert.ok(!vendor.signals.some((s) => s.id === "code-without-tests"));
  assert.ok(vendor.signals.some((s) => s.id === "deps-changed"));

  // godotengine/godot#126804: a version bump in config.gradle is build
  // config, not product code that needs unit tests.
  const gradle = analyzePr({
    title: "[Android] Update thirdparty OpenXR to 1.1.65",
    body: "Bumps the vendored OpenXR loader to the latest release.",
    files: [{ filename: "platform/android/java/app/config.gradle", additions: 1, deletions: 1 }],
  });
  assert.ok(!gradle.signals.some((s) => s.id === "code-without-tests"));

  // home-assistant/core#200787: bot bumping requirements_test.txt is a
  // routine deps bump, not a tests-only PR.
  const reqBot = analyzePr({
    title: "Update types stubs",
    body: "",
    user: { login: "home-assistant[bot]", type: "Bot" },
    files: [{ filename: "requirements_test.txt", additions: 4, deletions: 4 }],
  });
  assert.deepEqual(reqBot.signals, []);

  // BurntSushi/ripgrep#3219: docs-only with an empty body is info, not
  // warn — the diff and title carry the context. Code with an empty
  // body still warns.
  const docs = analyzePr({
    title: "doc: replace the link of 1995-watson.pdf due to previous one is lost",
    body: "",
    files: [{ filename: "GUIDE.md", additions: 2, deletions: 2 }],
  });
  assert.equal(docs.signals.find((s) => s.id === "empty-description")?.severity, "info");
  assert.equal(docs.attention, "low");
  const code = analyzePr({
    title: "fix: correct the retry backoff calculation",
    body: "",
    files: [{ filename: "src/retry.ts", additions: 5, deletions: 2 }],
  });
  assert.equal(code.signals.find((s) => s.id === "empty-description")?.severity, "warn");
});

test("no-verification: tests touched or real screenshot counts, bare claim does not", () => {
  const base = {
    title: "fix: correct the retry backoff calculation",
    files: [{ filename: "src/retry.ts", additions: 5, deletions: 2 }],
  };
  assert.ok(ids({ ...base, body: "This changes the backoff. Fixes #9." }).includes("no-verification"));
  assert.ok(
    !ids({ ...base, body: "Screenshot attached. Fixes #9. ![before](https://example.com/a.png)" })
      .includes("no-verification"),
  );
  assert.ok(
    ids({ ...base, body: "Screenshot available on request, trust me. Fixes #9." })
      .includes("no-verification"),
  );
  const withTests = {
    ...base,
    body: "This changes the backoff. Fixes #9.",
    files: [...base.files, { filename: "src/retry.test.ts", additions: 9, deletions: 0 }],
  };
  assert.ok(!ids(withTests).includes("no-verification"));
});

test("no-linked-issue: title refs and trailers count", () => {
  const base = {
    body: "A sufficiently long description of the change being made here.",
    files: [{ filename: "src/a.ts", additions: 3, deletions: 1 }, { filename: "src/a.test.ts", additions: 3, deletions: 0 }],
  };
  assert.ok(ids({ ...base, title: "fix: correct the retry backoff" }).includes("no-linked-issue"));
  assert.ok(!ids({ ...base, title: "Refs #33718 -- remove obsolete flag" }).includes("no-linked-issue"));
  assert.ok(!ids({ ...base, title: "fix: correct backoff (org/repo#42)" }).includes("no-linked-issue"));
});

test("empty-description: refs-only body with specific title is info, not warn", () => {
  const a = analyzePr({
    title: "fix: add dummy implementation to fix type error",
    body: "refs #24341 #24308",
    files: [{ filename: "src/a.ts", additions: 7, deletions: 2 }],
  });
  assert.equal(a.signals.find((s) => s.id === "empty-description")?.severity, "info");
  assert.equal(a.attention, "medium"); // not high from two correlated warns
  const b = analyzePr({
    title: "fix: add dummy implementation to fix type error",
    body: "please merge",
    files: [{ filename: "src/a.ts", additions: 7, deletions: 2 }],
  });
  assert.equal(b.signals.find((s) => s.id === "empty-description")?.severity, "warn");
});

test("vague-title: CJK titles are judged by meaning, not latin length", () => {
  const base = { body: goodBody, files: [{ filename: "README.md", additions: 1, deletions: 1 }] };
  assert.ok(!ids({ ...base, title: "修复空指针" }).includes("vague-title"));
  assert.ok(!ids({ ...base, title: "fix: 修复 webhook 重试时的空指针" }).includes("vague-title"));
  assert.ok(ids({ ...base, title: "修复" }).includes("vague-title"));
  assert.ok(ids({ ...base, title: "bugfix" }).includes("vague-title"));
});

test("boundaries: malformed library input, markdown injection, unclosed comment", () => {
  // @ts-expect-error deliberately malformed
  const a = analyzePr({ title: 42, body: {}, files: [null, { filename: 7 }, { filename: "src/a.ts", additions: -5, deletions: Number.NaN }] });
  assert.equal(a.stats.files, 1);
  assert.equal(a.stats.additions, 0);
  // Non-string identity fields and a null PR are tolerated the same way:
  // unknown author/bot status, never a TypeError.
  const base = { title: "fix: something meaningful here", body: goodBody, files: [] };
  // @ts-expect-error deliberately malformed
  assert.ok(analyzePr({ ...base, author_association: 42 }));
  // @ts-expect-error deliberately malformed
  assert.ok(analyzePr({ ...base, user: { login: 42, type: "User" } }));
  // @ts-expect-error deliberately malformed
  assert.ok(analyzePr({ ...base, user: { login: "alice", type: 42 } }));
  // @ts-expect-error deliberately malformed
  assert.equal(analyzePr(null).stats.files, 0);
  const evil = {
    title: "update\n## Injected heading `code`",
    body: "",
    files: [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
  };
  const card = renderCard(evil, analyzePr(evil));
  assert.ok(!card.includes("\n## Injected"));
  assert.equal(stripTemplate("Real text here.\n<!-- unclosed template"), "Real text here.");
});

test("minified-only change counts as code, not generated", () => {
  const a = analyzePr({
    title: "chore: rebuild the bundled script output",
    body: goodBody,
    files: [{ filename: "static/app.min.js", additions: 1, deletions: 1 }],
  });
  assert.equal(a.stats.generatedFiles, 0);
  assert.ok(a.signals.some((s) => s.id === "code-without-tests"));
});

// --- boundary cases from the 2026-12 false-positive review ------------------

test("pure rename PR is not a huge untested diff; rename with edits still counts", () => {
  const moved = analyzePr({
    title: "chore: move modules to packages/core directory",
    body: "Pure rename, no content change. Verified with npm test.",
    files: Array.from({ length: 60 }, (_, i) => ({
      filename: `src/new/mod${i}.ts`, additions: 0, deletions: 0, status: "renamed",
    })),
  });
  assert.deepEqual(moved.signals, []);
  assert.equal(moved.stats.renamedFiles, 60);
  assert.equal(moved.stats.countedFiles, 0);
  // A rename that also rewrites the file is real review volume again.
  const rewritten = ids({
    title: "chore: move and rewrite the parser module",
    body: goodBody,
    files: [{ filename: "src/new/parse.ts", additions: 100, deletions: 100, status: "renamed" }],
  });
  assert.ok(rewritten.includes("code-without-tests"));
  // Renaming a file INTO the workflows dir is still a CI change.
  const intoCi = ids({
    title: "ci: move the release workflow into place",
    body: "Verified YAML parses and actionlint passes on it.",
    files: [{ filename: ".github/workflows/release.yml", additions: 0, deletions: 0, status: "renamed" }],
  });
  assert.ok(intoCi.includes("ci-workflow-changed"));
});

test("pure deletion of code does not demand new tests", () => {
  const a = analyzePr({
    title: "remove legacy billing module entirely",
    body: "Dead code, no callers left. Verified with npm test, refs #9.",
    files: [{ filename: "src/legacy.ts", additions: 0, deletions: 900, status: "removed" }],
  });
  const got = a.signals.map((s) => s.id);
  assert.ok(!got.includes("code-without-tests"));
  assert.ok(got.includes("heavy-deletions")); // still worth confirming intent
  // Mixed modify + delete: the surviving code still needs tests.
  const mixed = ids({
    title: "refactor: fold legacy billing into the new module",
    body: goodBody,
    files: [
      { filename: "src/legacy.ts", additions: 0, deletions: 900, status: "removed" },
      { filename: "src/billing.ts", additions: 50, deletions: 10, status: "modified" },
    ],
  });
  assert.ok(mixed.includes("code-without-tests"));
});

test("lockfile-only PR gets no description/issue nagging", () => {
  const a = analyzePr({
    title: "chore: refresh lockfile after registry change",
    body: "",
    files: [{ filename: "pnpm-lock.yaml", additions: 5000, deletions: 5000 }],
  });
  assert.deepEqual(a.signals.map((s) => s.id), ["generated-heavy"]);
  assert.equal(a.attention, "low");
});

test("concise CJK description is not an empty description", () => {
  const got = ids({
    title: "修复登录页空指针问题",
    body: "修复了登录时空指针。已测试验证通过。",
    files: [
      { filename: "src/a.ts", additions: 5, deletions: 5 },
      { filename: "test/a.test.ts", additions: 5, deletions: 0 },
    ],
  });
  assert.ok(!got.includes("empty-description"));
  assert.ok(!got.includes("vague-title"));
  // A genuinely empty CJK body still fires.
  const empty = ids({
    title: "修复登录页空指针问题",
    body: "修了。",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 5 }],
  });
  assert.ok(empty.includes("empty-description"));
});

test("executable test fixture is info; shipped executable warns", () => {
  const fixture = analyzePr({
    title: "test: add fixture binary for the parser",
    body: "Fixture for a regression. Verified with npm test, refs #3.",
    files: [
      { filename: "test/fixtures/sample.exe", additions: 0, deletions: 0, status: "added" },
      { filename: "test/parse.test.ts", additions: 10, deletions: 0 },
    ],
  });
  assert.equal(fixture.signals.find((s) => s.id === "binary-files")?.severity, "info");
  const shipped = analyzePr({
    title: "feat: bundle the native helper binary",
    body: goodBody,
    files: [{ filename: "bin/helper.exe", additions: 0, deletions: 0, status: "added" }],
  });
  assert.equal(shipped.signals.find((s) => s.id === "binary-files")?.severity, "warn");
});

test("VERSION matches package.json (no hardcoded drift)", async () => {
  const { VERSION } = await import("../src/index.js");
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test("asset/binary/data-only PRs do not demand tests; bun.lockb is generated", () => {
  for (const filename of ["assets/hero.png", "src/logo.svg", "data/table.csv"]) {
    const got = ids({
      title: "Add new asset for the landing page",
      body: goodBody,
      files: [{ filename, additions: 5, deletions: 0 }],
    });
    assert.ok(!got.includes("code-without-tests"), filename);
  }
  const lock = analyzePr({
    title: "chore: update bun lockfile entries",
    body: goodBody,
    files: [{ filename: "bun.lockb", additions: 900, deletions: 900 }],
  });
  assert.equal(lock.stats.generatedFiles, 1);
  assert.ok(!lock.signals.some((s) => s.id === "large-diff"));
});

test("CI precision: workflows README is docs, bitbucket/buildkite count", () => {
  const readme = ids({
    title: "docs: explain the workflow setup",
    body: goodBody,
    files: [{ filename: ".github/workflows/README.md", additions: 5, deletions: 1 }],
  });
  assert.ok(!readme.includes("ci-workflow-changed"));
  for (const filename of [
    ".github/workflows/ci.yml", ".github/actions/setup/action.yml",
    ".github/actions/setup/run.sh", "bitbucket-pipelines.yml",
    ".buildkite/pipeline.yml", ".gitlab/ci/test.yml",
  ]) {
    const got = ids({
      title: "ci: adjust the pipeline configuration",
      body: goodBody,
      files: [{ filename, additions: 5, deletions: 1 }],
    });
    assert.ok(got.includes("ci-workflow-changed"), filename);
  }
});

test("verification/issue keywords need real content, not substrings", () => {
  // "latest" contains "test"; "fixes the bug" links no issue.
  const got = ids({
    title: "Update the feed ordering logic",
    body: "This uses the latest ordering and fixes the bug for all users everywhere.",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
  });
  assert.ok(got.includes("no-verification"));
  assert.ok(got.includes("no-linked-issue"));
  const linked = ids({
    title: "Update the feed ordering logic",
    body: "Closes GH-123. Tested manually against the staging environment.",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
  });
  assert.ok(!linked.includes("no-linked-issue"));
  assert.ok(!linked.includes("no-verification"));
});

test("untouched template checkboxes are boilerplate; checked boxes count", () => {
  const untouched = ids({
    title: "Update the feed ordering logic",
    body: "## Checklist\n- [ ] I have tested this change thoroughly\n- [ ] I have updated the documentation accordingly",
    files: [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
  });
  assert.ok(untouched.includes("empty-description"));
  assert.equal(stripTemplate("- [x] Tested on staging"), "- [x] Tested on staging");
});

test("glob matching does not backtrack exponentially", () => {
  const started = Date.now();
  assert.equal(matchGlob("a*a*a*a*a*a*a*a*b", "a".repeat(60)), false);
  assert.ok(matchGlob("a/**/b.ts", "a/b.ts"));
  assert.ok(matchGlob("a/**/b.ts", "a/x/y/b.ts"));
  assert.ok(!matchGlob("a/**/b.ts", "a/x/y/c.ts"));
  assert.ok(matchGlob("src/?.ts", "src/a.ts"));
  assert.ok(!matchGlob("src/?.ts", "src/ab.ts"));
  assert.ok(Date.now() - started < 1000, "glob match must be polynomial");
});

test("non-finite line counts are clamped; maintenance titles skip nagging", () => {
  const a = analyzePr({
    title: "feat: add the new cache layer here",
    body: goodBody,
    files: [{ filename: "src/a.ts", additions: Infinity, deletions: NaN }],
  });
  assert.equal(a.stats.additions, 0);
  assert.equal(a.stats.deletions, 0);
  for (const title of ['Revert "feat: add cache layer"', "Merge branch 'main' into feat", "chore(release): v1.2.3"]) {
    const got = ids({
      title, body: "",
      files: [{ filename: "src/a.ts", additions: 1, deletions: 5 }],
    });
    assert.ok(!got.includes("empty-description"), title);
  }
  // Self-hosted automation under a plain User account is still a bot.
  const bot = ids({
    title: "Update dependency foo to v2",
    body: "",
    user: { login: "renovate-bot", type: "User" },
    files: [{ filename: "package.json", additions: 1, deletions: 1 }],
  });
  assert.ok(!bot.includes("empty-description"));
  assert.ok(!bot.includes("deps-changed"));
});

test("generatedHeavy/heavyDeletions thresholds are configurable and validated", () => {
  const pr = {
    title: "chore: refresh the lockfile and prune dead code",
    body: goodBody,
    files: [
      { filename: "package-lock.json", additions: 200, deletions: 200 },
      { filename: "src/a.ts", additions: 10, deletions: 100 },
    ],
  };
  // Defaults (500 lines/80%, 200 deletions/4x): neither fires.
  const def = ids(pr);
  assert.ok(!def.includes("generated-heavy"));
  assert.ok(!def.includes("heavy-deletions"));
  const tuned = ids(pr, {
    thresholds: {
      generatedHeavy: { minLines: 100, minShare: 0.5 },
      heavyDeletions: { minDeletions: 50, ratio: 2 },
    },
  });
  assert.ok(tuned.includes("generated-heavy"));
  assert.ok(tuned.includes("heavy-deletions"));
  // Raising them suppresses again; partial merge keeps the other default.
  const raised = ids(pr, { thresholds: { generatedHeavy: { minShare: 0.99 } } });
  assert.ok(!raised.includes("generated-heavy"));
  for (const bad of [
    { thresholds: { generatedHeavy: { minShare: 1.5 } } },
    { thresholds: { generatedHeavy: { minShare: 0 } } },
    { thresholds: { generatedHeavy: { minLines: -1 } } },
    { thresholds: { heavyDeletions: { ratio: 0.5 } } },
    { thresholds: { heavyDeletions: { nope: 1 } } },
    { thresholds: { generatedHeavy: 5 } },
  ]) {
    assert.throws(() => analyzePr(pr, bad), ConfigError, JSON.stringify(bad));
  }
});

test(".gitattributes linguist-generated counts as generated, last rule wins", () => {
  const big = { filename: "src/api/client.ts", additions: 3000, deletions: 0 };
  const base = { title: "feat: regenerate the API client bindings", body: goodBody, files: [big] };
  // Without attributes it is a huge untested code diff.
  assert.ok(ids(base).includes("huge-diff"));
  // Marked generated on the base branch: excluded from counted stats.
  const marked = analyzePr({ ...base, gitattributes: "src/api/** linguist-generated\n" });
  assert.equal(marked.stats.generatedFiles, 1);
  assert.equal(marked.stats.countedFiles, 0);
  assert.ok(!marked.signals.some((s) => s.id === "huge-diff"));
  assert.ok(marked.signals.some((s) => s.id === "generated-heavy"));
  // Last matching rule wins; -linguist-generated re-counts it.
  const unmarked = analyzePr({
    ...base,
    gitattributes: "src/api/** linguist-generated\nsrc/api/client.ts -linguist-generated\n",
  });
  assert.equal(unmarked.stats.countedFiles, 1);
  // Explicit =false overrides even the built-in heuristic (vendor/ here),
  // and !linguist-generated falls back to that heuristic.
  const vendor = { filename: "vendor/lib.js", additions: 10, deletions: 0 };
  const pr = { title: "fix: patch the vendored parser by hand", body: goodBody, files: [vendor] };
  assert.equal(analyzePr(pr).stats.generatedFiles, 1);
  assert.equal(analyzePr({ ...pr, gitattributes: "vendor/** linguist-generated=false" }).stats.countedFiles, 1);
  assert.equal(analyzePr({ ...pr, gitattributes: "vendor/** !linguist-generated" }).stats.generatedFiles, 1);
});

test(".gitattributes pattern semantics: basename, anchoring, classes, comments", () => {
  const check = (gitattributes: string, filename: string) =>
    analyzePr({
      title: "chore: refresh generated output files", body: goodBody,
      files: [{ filename, additions: 5, deletions: 0 }], gitattributes,
    }).stats.generatedFiles === 1;
  assert.ok(check("*.pb.cc linguist-generated", "a/b/c.pb.cc"));       // basename anywhere
  assert.ok(check("/gen/** linguist-generated", "gen/x.ts"));          // root-anchored
  assert.ok(!check("/gen/** linguist-generated", "src/gen/x.ts"));     // …not nested
  assert.ok(check("docs/[a-z]*.html linguist-generated", "docs/api.html"));
  assert.ok(!check("docs/[a-z]*.html linguist-generated", "docs/API.html"));
  assert.ok(!check("# *.ts linguist-generated", "src/a.ts"));          // comment
  assert.ok(!check("[attr]gen linguist-generated\n*.ts gen", "src/a.ts")); // macro not resolved
  assert.ok(!check("src/*.ts text", "src/a.ts"));                      // other attrs ignored
  assert.ok(!check("build/ linguist-generated", "build/x.js"));        // dir pattern: no recursion
  // A workflow marked generated still fires the CI signal.
  const ci = ids({
    title: "ci: regenerate the release workflow file", body: goodBody,
    files: [{ filename: ".github/workflows/release.yml", additions: 50, deletions: 0 }],
    gitattributes: ".github/workflows/** linguist-generated",
  });
  assert.ok(ci.includes("ci-workflow-changed"));
});

// --- renames judge both ends (previous_filename) ---------------------------
// Path-identity signals must see the old path too: renaming a workflow
// out of .github/workflows/ disables CI exactly like deleting it, and
// used to produce no signal at all because only `filename` was checked.

test("renaming a workflow out of its CI path fires ci-workflow-changed", () => {
  const disabled = analyzePr({
    title: "chore: tidy up the workflow files",
    body: goodBody,
    files: [{
      filename: ".github/workflows/ci.yml.disabled",
      previous_filename: ".github/workflows/ci.yml",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  const ci = disabled.signals.find((s) => s.id === "ci-workflow-changed");
  assert.equal(ci?.severity, "warn");
  assert.match(ci?.detail ?? "", /ci\.yml → .*ci\.yml\.disabled/);
  assert.match(ci?.detail ?? "", /stops running/);
  assert.equal(disabled.attention, "medium");

  // Same for the other CI shapes, and for a rename with edits.
  assert.ok(ids({
    title: "chore: retire the old pipeline definition",
    body: goodBody,
    files: [{
      filename: "old/gitlab-ci.yml.bak", previous_filename: ".gitlab-ci.yml",
      additions: 2, deletions: 2, status: "renamed",
    }],
  }).includes("ci-workflow-changed"));

  // Renaming within the workflows dir is a CI change, but nothing was
  // disabled, so the detail does not claim otherwise.
  const within = analyzePr({
    title: "ci: rename workflow to match its job",
    body: goodBody,
    files: [{
      filename: ".github/workflows/test.yml",
      previous_filename: ".github/workflows/ci.yml",
      additions: 0, deletions: 0, status: "renamed",
    }],
  }).signals.find((s) => s.id === "ci-workflow-changed");
  assert.ok(within);
  assert.doesNotMatch(within.detail, /stops running/);
});

test("pure rename into/out of a dependency manifest fires deps-changed", () => {
  for (const file of [
    { filename: "package.json.bak", previous_filename: "package.json" },
    { filename: "package.json", previous_filename: "draft-manifest.json" },
    { filename: "go.mod.old", previous_filename: "go.mod" },
  ]) {
    const got = ids({
      title: "chore: tidy the project root files",
      body: goodBody,
      files: [{ ...file, additions: 0, deletions: 0, status: "renamed" }],
    });
    assert.ok(got.includes("deps-changed"), JSON.stringify(file));
  }
  // Bot exemption still applies to manifest renames.
  const bot = ids({
    title: "chore(deps): rotate the manifest file",
    body: goodBody,
    user: { login: "dependabot[bot]", type: "Bot" },
    files: [{
      filename: "package.json.bak", previous_filename: "package.json",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  assert.ok(!bot.includes("deps-changed"));
});

test("manifest renamed onto a generated path still fires deps-changed", () => {
  // Generated-ness is per end: renaming Gemfile onto its lockfile (or a
  // manifest into vendor/ or a linguist-generated tree) removes the
  // manifest just as deleting it would — it must not escape the signal
  // merely because the destination path looks generated.
  for (const file of [
    { filename: "Gemfile.lock", previous_filename: "Gemfile" },
    { filename: "vendor/package.json", previous_filename: "package.json" },
    { filename: "generated/package.json", previous_filename: "package.json" },
  ]) {
    const got = ids({
      title: "chore: tidy the project root files",
      body: goodBody,
      files: [{ ...file, additions: 0, deletions: 0, status: "renamed" }],
    });
    assert.ok(got.includes("deps-changed"), JSON.stringify(file));
  }
  const marked = ids({
    title: "chore: tidy the project root files",
    body: goodBody,
    gitattributes: "snapshots/** linguist-generated\n",
    files: [{
      filename: "snapshots/package.json", previous_filename: "package.json",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  assert.ok(marked.includes("deps-changed"));
  // Controls: a manifest generated at its own end stays excluded — a
  // vendored manifest edit, and a manifest the base branch itself marks
  // linguist-generated being renamed away.
  assert.ok(!ids({
    title: "chore: refresh the vendored tree",
    body: goodBody,
    files: [{ filename: "vendor/package.json", additions: 1, deletions: 1 }],
  }).includes("deps-changed"));
  assert.ok(!ids({
    title: "chore: tidy the project root files",
    body: goodBody,
    gitattributes: "package.json linguist-generated\n",
    files: [{
      filename: "package.json.bak", previous_filename: "package.json",
      additions: 0, deletions: 0, status: "renamed",
    }],
  }).includes("deps-changed"));
});

test("ordinary renames stay quiet; previous_filename only counts for renames", () => {
  // A plain module move is still not review volume or a policy event.
  assert.deepEqual(ids({
    title: "refactor: move parser into the core package",
    body: goodBody,
    files: [{
      filename: "src/core/parser.ts", previous_filename: "src/parser.ts",
      additions: 0, deletions: 0, status: "renamed",
    }],
  }), []);
  // A copy leaves the original in place: previous_filename on a copied
  // (or modified) file is not a removal from the old path.
  for (const status of ["copied", "modified", "added"]) {
    assert.ok(!ids({
      title: "docs: add a workflow example for contributors",
      body: goodBody,
      files: [{
        filename: "docs/ci-example.yml",
        previous_filename: ".github/workflows/ci.yml",
        additions: 40, deletions: 0, status,
      }],
    }).includes("ci-workflow-changed"), status);
  }
  // Malformed previous_filename values are ignored, never a crash.
  for (const previous_filename of ["", ".github/workflows/ci.yml.disabled", 42, null]) {
    const got = ids({
      title: "chore: tidy up the workflow files",
      body: goodBody,
      files: [{
        filename: ".github/workflows/ci.yml.disabled",
        previous_filename: previous_filename as never,
        additions: 0, deletions: 0, status: "renamed",
      }],
    });
    assert.ok(!got.includes("ci-workflow-changed"), JSON.stringify(previous_filename));
  }
  // ignorePaths still wins over both ends: archiving a workflow into
  // an ignored tree is the maintainer's declared choice.
  assert.deepEqual(ids({
    title: "chore: archive the old workflow file",
    body: goodBody,
    files: [{
      filename: "archive/ci.yml", previous_filename: ".github/workflows/ci.yml",
      additions: 0, deletions: 0, status: "renamed",
    }],
  }, { ignorePaths: ["archive/**"] }), []);
});

test("renaming a binary to a non-binary extension still fires binary-files", () => {
  // Content does not become reviewable by changing its extension:
  // helper.exe -> helper.dat used to produce a clean, low-attention
  // card (pure rename, new path not binary-shaped).
  const exe = analyzePr({
    title: "chore: rename the helper tool data file",
    body: goodBody,
    files: [{
      filename: "tools/helper.dat", previous_filename: "tools/helper.exe",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  const signal = exe.signals.find((s) => s.id === "binary-files");
  assert.equal(signal?.severity, "warn");
  assert.match(signal?.detail ?? "", /helper\.exe → tools\/helper\.dat/);
  assert.match(signal?.detail ?? "", /still binary/);
  assert.equal(exe.stats.binaryFiles, 1);
  assert.equal(exe.attention, "medium");

  // Media renamed to a text extension is still binary content (info).
  const png = analyzePr({
    title: "chore: rename the logo asset file",
    body: goodBody,
    files: [{
      filename: "assets/logo.txt", previous_filename: "assets/logo.png",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  assert.equal(png.signals.find((s) => s.id === "binary-files")?.severity, "info");

  // Severity is judged per end: a fixture executable renamed out of
  // the fixtures is binary info, not a shipped-executable warn; a
  // shipped executable renamed into the fixtures still warns, exactly
  // as deleting it would.
  const fixtureOut = analyzePr({
    title: "chore: move the sample binary out of fixtures",
    body: goodBody,
    files: [{
      filename: "tools/sample.dat", previous_filename: "test/fixtures/sample.exe",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  assert.equal(
    fixtureOut.signals.find((s) => s.id === "binary-files")?.severity, "info");
  const shippedIn = analyzePr({
    title: "chore: move the helper binary into fixtures",
    body: goodBody,
    files: [{
      filename: "test/fixtures/helper.exe", previous_filename: "tools/helper.exe",
      additions: 0, deletions: 0, status: "renamed",
    }],
  });
  assert.equal(
    shippedIn.signals.find((s) => s.id === "binary-files")?.severity, "warn");
});
