import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzePr, parseSignalGateYaml, renderCard, resolveConfig,
  ConfigError, YamlError, type PullRequestInput, type PrFile,
} from "../src/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const goodBody = "Fixes #12. Verified with npm test and a manual repro.";
const pr = (files: PrFile[], extra: Partial<PullRequestInput> = {}): PullRequestInput => ({
  title: "feat: update the thing properly",
  body: goodBody,
  files,
  ...extra,
});
const f = (filename: string, additions = 10, deletions = 0, status?: string): PrFile =>
  ({ filename, additions, deletions, ...(status ? { status } : {}) });
const ids = (p: PullRequestInput, cfg?: unknown) => analyzePr(p, cfg).signals.map((s) => s.id);
const bucket = (p: PullRequestInput, cfg: unknown, pattern: string | null) =>
  analyzePr(p, cfg).stats.pathRules?.find((r) => r.pattern === pattern);

// Monorepo fixture: docs lenient, core strict, everything else global.
const monorepo = {
  pathThresholds: [
    {
      pattern: "docs/**",
      requireTests: false,
      thresholds: {
        large: { files: 100, lines: 5000 },
        huge: { files: 200, lines: 10000 },
        heavyDeletions: { minDeletions: 5000, ratio: 4 },
      },
    },
    {
      pattern: "packages/core/**",
      requireTests: true,
      thresholds: {
        large: { files: 5, lines: 200 },
        huge: { files: 10, lines: 500 },
      },
    },
  ],
};

// ------------------------------------------------------------- opt-in only

test("per-path: no rules (or empty list) is byte-identical to global behaviour", () => {
  const shapes: PullRequestInput[] = [
    pr([f("src/a.ts", 100, 50)]),                                        // code w/o tests
    pr(Array.from({ length: 60 }, (_, i) => f(`src/f${i}.ts`))),        // huge
    pr([f("src/old.ts", 0, 900, "removed")]),                            // heavy deletions
    pr([f("docs/guide.md", 3000)]),                                      // docs volume
    pr([]),                                                              // empty
  ];
  for (const shape of shapes) {
    const base = analyzePr(shape);
    for (const cfg of [undefined, {}, { pathThresholds: [] }]) {
      const got = analyzePr(shape, cfg);
      assert.equal(JSON.stringify(got), JSON.stringify(base));
      assert.equal(renderCard(shape, got), renderCard(shape, base));
      assert.ok(!("pathRules" in got.stats), "no pathRules key without rules");
    }
  }
});

test("per-path: resolved config is idempotent and inherits globals", () => {
  const resolved = resolveConfig({
    requireTests: false,
    thresholds: { heavyDeletions: { minDeletions: 42, ratio: 3 } },
    pathThresholds: [{ pattern: "docs/", thresholds: { large: { lines: 900 } } }],
  });
  assert.equal(resolved.pathThresholds[0].pattern, "docs/**", "trailing slash normalized");
  assert.equal(resolved.pathThresholds[0].requireTests, false, "inherits global requireTests");
  assert.equal(resolved.pathThresholds[0].thresholds.large.files, 20, "inherits large.files");
  assert.equal(resolved.pathThresholds[0].thresholds.large.lines, 900);
  assert.equal(resolved.pathThresholds[0].thresholds.heavyDeletions.minDeletions, 42);
  // The CLI resolves, then analyzePr resolves again: must be a fixed point.
  assert.deepEqual(resolveConfig(resolved), resolved);
  const shape = pr([f("docs/a.md", 950)]);
  assert.deepEqual(analyzePr(shape, resolved), analyzePr(shape, {
    requireTests: false,
    thresholds: { heavyDeletions: { minDeletions: 42, ratio: 3 } },
    pathThresholds: [{ pattern: "docs/", thresholds: { large: { lines: 900 } } }],
  }));
});

// ------------------------------------------------------------ size buckets

test("per-path: docs bucket is lenient, core bucket is strict, default unchanged", () => {
  // 30 docs files / 3,000 lines: huge under global thresholds, fine for docs.
  const docsPr = pr(Array.from({ length: 30 }, (_, i) => f(`docs/page${i}.md`, 100)));
  assert.ok(ids(docsPr).includes("huge-diff"), "global would alert");
  const docs = analyzePr(docsPr, monorepo);
  assert.ok(!docs.signals.some((s) => s.id.includes("diff")));
  assert.equal(bucket(docsPr, monorepo, "docs/**")?.countedFiles, 30);
  assert.equal(bucket(docsPr, monorepo, null)?.countedFiles, 0);
  assert.match(renderCard(docsPr, docs), /Per-path rules applied: `docs\/\*\*` \(30 counted/);

  // 6 core files: nothing globally, large for core (>5 files).
  const corePr = pr([
    ...Array.from({ length: 6 }, (_, i) => f(`packages/core/src/m${i}.ts`)),
    f("packages/core/test/m.test.ts"),
  ]);
  assert.ok(!ids(corePr).some((id) => id.includes("diff")), "global is silent");
  const core = analyzePr(corePr, monorepo);
  const large = core.signals.find((s) => s.id === "large-diff");
  assert.equal(large?.severity, "warn");
  assert.match(large?.detail ?? "", /per-path rule `packages\/core\/\*\*`: 7 counted file\(s\)/);
  assert.match(large?.detail ?? "", /large threshold: >5 files or >200 lines/);
  assert.ok(!(large?.detail ?? "").includes("docs/**"), "buckets under threshold are not listed");

  // 11 core files crosses core huge (>10): alert, still one signal.
  const hugePr = pr([
    ...Array.from({ length: 11 }, (_, i) => f(`packages/core/src/m${i}.ts`)),
    f("packages/core/test/m.test.ts"),
  ]);
  const huge = analyzePr(hugePr, monorepo);
  assert.deepEqual(huge.signals.filter((s) => s.id.includes("diff")).map((s) => s.id), ["huge-diff"]);
  assert.equal(huge.attention, "high");

  // Unmatched paths keep global thresholds and say so.
  const srcPr = pr(Array.from({ length: 25 }, (_, i) => f(`src/f${i}.ts`)));
  const src = analyzePr(srcPr, monorepo);
  const srcLarge = src.signals.find((s) => s.id === "large-diff");
  assert.match(srcLarge?.detail ?? "", /default rules \(no per-path rule matched\): 25 counted/);
  assert.match(srcLarge?.detail ?? "", /large threshold: >20 files or >800 lines/);
});

test("per-path: size is per bucket, so a spread-out PR under each limit is silent", () => {
  // Total 30 files / 900 lines would be large globally; each bucket is
  // under its own limit (docs lenient, default 15 files / 150 lines).
  const spread = pr([
    ...Array.from({ length: 15 }, (_, i) => f(`docs/p${i}.md`, 50)),
    ...Array.from({ length: 15 }, (_, i) => f(`src/f${i}.ts`)),
    f("test/f.test.ts"),
  ]);
  assert.ok(ids(spread).includes("large-diff"), "global total is large");
  assert.ok(!ids(spread, monorepo).some((id) => id.includes("diff")));
});

// -------------------------------------------------------- requireTests rules

test("per-path: requireTests overrides in both directions, category still decides", () => {
  // Global off, core on: core code without tests warns and names the rule.
  const strictCore = { requireTests: false, pathThresholds: monorepo.pathThresholds };
  const coreCode = pr([f("packages/core/src/a.ts")]);
  const warn = analyzePr(coreCode, strictCore).signals.find((s) => s.id === "code-without-tests");
  assert.equal(warn?.severity, "warn");
  assert.match(warn?.detail ?? "", /per-path rule `packages\/core\/\*\*` \(1 code file\(s\)\)/);
  assert.match(warn?.detail ?? "", /anywhere in the PR/);

  // Code under docs/ (an example snippet) does not demand tests.
  assert.ok(!ids(pr([f("docs/example.ts")]), monorepo).includes("code-without-tests"));
  // ...but the same file shape under src/ (default bucket) does.
  const srcWarn = analyzePr(pr([f("src/example.ts")]), monorepo)
    .signals.find((s) => s.id === "code-without-tests");
  assert.match(srcWarn?.detail ?? "", /default rules \(no per-path rule matched\) \(1 code file\(s\)\)/);

  // A Markdown file inside strict core is docs, not code: no test demand.
  assert.ok(!ids(pr([f("packages/core/README.md")]), strictCore).includes("code-without-tests"));
  // Test-shaped prose under docs/ is not a test and does not satisfy core.
  assert.ok(ids(pr([f("packages/core/src/a.ts"), f("docs/parser.test.md")]), strictCore)
    .includes("code-without-tests"));
  // A real test anywhere (here: default bucket) satisfies the core bucket.
  assert.ok(!ids(pr([f("packages/core/src/a.ts"), f("test/a.test.ts")]), strictCore)
    .includes("code-without-tests"));
});

// ------------------------------------------------------------- rule priority

test("per-path: most specific rule wins, declaration order breaks exact ties", () => {
  const nested = {
    pathThresholds: [
      { pattern: "packages/**", thresholds: { large: { files: 100, lines: 5000 }, huge: { files: 200, lines: 9000 } } },
      { pattern: "packages/core/**", thresholds: { large: { files: 2, lines: 100 }, huge: { files: 5, lines: 500 } } },
    ],
  };
  const corePr = pr([f("packages/core/a.ts"), f("packages/core/b.ts"), f("packages/core/c.ts"), f("test/x.test.ts")]);
  for (const cfg of [nested, { pathThresholds: [...nested.pathThresholds].reverse() }]) {
    assert.ok(ids(corePr, cfg).includes("large-diff"), "core rule wins either order");
    assert.equal(bucket(corePr, cfg, "packages/core/**")?.countedFiles, 3);
    assert.equal(bucket(corePr, cfg, "packages/**")?.countedFiles, 0);
  }
  // A docs/ rule beats a bare extension rule for files under docs/.
  const extVsDir = {
    pathThresholds: [
      { pattern: "**/*.md", thresholds: { large: { files: 1, lines: 10 }, huge: { files: 5, lines: 100 } } },
      { pattern: "docs/**", thresholds: { large: { files: 100, lines: 5000 }, huge: { files: 200, lines: 9000 } } },
    ],
  };
  const docsPr = pr([f("docs/a.md"), f("docs/b.md"), f("docs/c.md")]);
  assert.ok(!ids(docsPr, extVsDir).some((id) => id.includes("diff")));
  assert.equal(bucket(docsPr, extVsDir, "docs/**")?.countedFiles, 3);
  assert.equal(bucket(docsPr, extVsDir, "**/*.md")?.countedFiles, 0);

  // Exact specificity tie (same literal prefix/chars/wildcards): the
  // rule declared first wins, in either declaration order.
  const exempt = { pattern: "**/a?.ts", requireTests: false };
  const strict = { pattern: "**/?b.ts", requireTests: true };
  const tiePr = pr([f("src/ab.ts")]);
  assert.ok(!ids(tiePr, { pathThresholds: [exempt, strict] }).includes("code-without-tests"));
  assert.ok(ids(tiePr, { pathThresholds: [strict, exempt] }).includes("code-without-tests"));
});

test("per-path: glob dialect and near-miss paths", () => {
  const cfg = {
    pathThresholds: [
      { pattern: "src/gen/*.ts", requireTests: false },
      { pattern: "packages/cor?/**", requireTests: false },
      { pattern: "docs/**", requireTests: false },
    ],
  };
  const shape = pr([
    f("src/gen/a.ts"),          // * within one segment: matches
    f("src/gen/deep/b.ts"),     // * must not cross /: default bucket
    f("packages/core/a.ts"),    // ? matches one char
    f("packages/cor/a.ts"),     // ? needs a char: default
    f("docs/guide.md"),
    f("docs2/guide.md"),        // prefix lookalike: default
    f("mydocs/guide.md"),       // not anchored at root segment: default
    f("docs"),                  // the directory name itself is not under docs/**
  ]);
  assert.equal(bucket(shape, cfg, "src/gen/*.ts")?.countedFiles, 1);
  assert.equal(bucket(shape, cfg, "packages/cor?/**")?.countedFiles, 1);
  assert.equal(bucket(shape, cfg, "docs/**")?.countedFiles, 1);
  assert.equal(bucket(shape, cfg, null)?.countedFiles, 5);

  // "**" alone matches everything (a whole-repo bucket).
  const all = { pathThresholds: [{ pattern: "**", requireTests: false }] };
  assert.equal(bucket(pr([f("anywhere/a.ts")]), all, "**")?.countedFiles, 1);
  assert.ok(!ids(pr([f("anywhere/a.ts")]), all).includes("code-without-tests"));
});

test("per-path: file path normalization for matching, case stays sensitive", () => {
  const shape = pr([
    f("./docs/a.md"),
    f("docs\\b.md"),
    f("docs//c.md"),
    f("Docs/d.md"),              // case differs: default bucket
    f("a/../docs/e.md"),         // .. is not resolved: default bucket
    f("/docs/f.md"),             // leading slash is not stripped: default
  ]);
  assert.equal(bucket(shape, monorepo, "docs/**")?.countedFiles, 3);
  assert.equal(bucket(shape, monorepo, null)?.countedFiles, 3);
});

// ------------------------------------------------------------ heavy deletions

test("per-path: heavy-deletions is per bucket with its own threshold", () => {
  // Docs mass-deletion is under the docs floor: silent (global would fire).
  const docsDel = pr([f("docs/old.md", 0, 1000, "removed")]);
  assert.ok(ids(docsDel).includes("heavy-deletions"));
  assert.ok(!ids(docsDel, monorepo).includes("heavy-deletions"));

  // Core deletion over the inherited global floor: fires, names the rule.
  const coreDel = pr([f("packages/core/src/old.ts", 0, 300, "removed")]);
  const sig = analyzePr(coreDel, monorepo).signals.find((s) => s.id === "heavy-deletions");
  assert.match(sig?.detail ?? "", /per-path rule `packages\/core\/\*\*`: \+0\/-300 counted lines/);
  assert.match(sig?.detail ?? "", /threshold: >=200 deletions and >=4x additions/);
  assert.ok(!ids(coreDel, monorepo).includes("code-without-tests"), "pure deletion needs no tests");

  // Spread across buckets, each under its floor: silent though total is 300.
  const spread = pr([f("docs/a.md", 0, 150, "removed"), f("src/b.ts", 0, 150, "removed")]);
  assert.ok(ids(spread).includes("heavy-deletions"));
  assert.ok(!ids(spread, monorepo).includes("heavy-deletions"));
});

// ------------------------------------------------- precedence and boundaries

test("per-path: ignore/generated/rename/binary precedence over buckets", () => {
  // ignorePaths wins over a matching rule.
  const ignored = pr([f("packages/core/src/a.ts", 5000)]);
  const withIgnore = { ...monorepo, ignorePaths: ["packages/core/**"] };
  assert.equal(analyzePr(ignored, withIgnore).stats.ignoredFiles, 1);
  assert.equal(bucket(ignored, withIgnore, "packages/core/**")?.countedFiles, 0);
  assert.ok(!ids(ignored, withIgnore).some((id) => id.includes("diff")));

  // Built-in generated and linguist-generated stay out of the strict bucket.
  const gen = pr([f("packages/core/gen/api.pb.go", 5000), f("packages/core/gen/client.ts", 5000)]);
  const genCfg = { ...monorepo };
  const withAttrs = { ...gen, gitattributes: "packages/core/gen/** linguist-generated\n" };
  assert.equal(analyzePr(withAttrs, genCfg).stats.generatedFiles, 2);
  assert.equal(bucket(withAttrs, genCfg, "packages/core/**")?.countedFiles, 0);
  assert.ok(!ids(withAttrs, genCfg).some((id) => id.includes("diff")));

  // -linguist-generated puts a lockfile back into counted, in its bucket.
  const lock = pr([f("docs/package-lock.json", 100)], {
    gitattributes: "docs/package-lock.json -linguist-generated\n",
  });
  assert.equal(bucket(lock, monorepo, "docs/**")?.countedFiles, 1);

  // Pure renames are not counted in any bucket; renames with edits are,
  // under the new path.
  const renames = pr(Array.from({ length: 20 }, (_, i) =>
    f(`packages/core/src/m${i}.ts`, 0, 0, "renamed")));
  assert.equal(analyzePr(renames, monorepo).stats.renamedFiles, 20);
  assert.equal(bucket(renames, monorepo, "packages/core/**")?.countedFiles, 0);
  assert.ok(!ids(renames, monorepo).some((id) => id.includes("diff")));
  const editedRename = pr([f("packages/core/src/a.ts", 300, 10, "renamed"), f("test/a.test.ts")]);
  assert.equal(bucket(editedRename, monorepo, "packages/core/**")?.countedFiles, 1);
  assert.ok(ids(editedRename, monorepo).includes("large-diff"), "300 lines over core large");

  // Binary files count toward their bucket's file count, and the binary
  // signal itself is unchanged; they still demand no tests.
  const bin = pr([f("packages/core/blob.exe", 0, 0)]);
  assert.ok(ids(bin, monorepo).includes("binary-files"));
  assert.equal(bucket(bin, monorepo, "packages/core/**")?.countedFiles, 1);
  assert.ok(!ids(bin, monorepo).includes("code-without-tests"));
});

test("per-path: empty and unmatched PRs still report every bucket", () => {
  const empty = analyzePr(pr([]), monorepo);
  assert.deepEqual(empty.stats.pathRules?.map((r) => [r.pattern, r.countedFiles]), [
    ["docs/**", 0], ["packages/core/**", 0], [null, 0],
  ]);
  assert.ok(!empty.signals.some((s) => s.id.includes("diff") || s.id === "code-without-tests"));
  assert.match(renderCard(pr([]), empty), /Per-path rules configured; no counted files/);

  // Effective thresholds are visible in JSON, including inherited ones.
  const coreStats = bucket(pr([f("packages/core/src/a.ts")]), monorepo, "packages/core/**");
  assert.equal(coreStats?.thresholds.large.lines, 200);
  assert.equal(coreStats?.thresholds.heavyDeletions.minDeletions, 200, "inherited global");
  assert.equal(coreStats?.requireTests, true);
});

// ---------------------------------------------------------------- validation

test("per-path: invalid rules are config errors, never silently ignored", () => {
  const bad: Array<[unknown, RegExp]> = [
    [{ pathThresholds: "docs/**" }, /must be an array/],
    [{ pathThresholds: ["docs/**"] }, /must be an object/],
    [{ pathThresholds: [{ requireTests: false }] }, /pattern.*required/],
    [{ pathThresholds: [{ pattern: "", requireTests: false }] }, /non-empty glob/],
    [{ pathThresholds: [{ pattern: 42, requireTests: false }] }, /non-empty glob/],
    [{ pathThresholds: [{ pattern: "/docs/**", requireTests: false }] }, /repo-relative/],
    [{ pathThresholds: [{ pattern: "../docs/**", requireTests: false }] }, /"\.\." path segments/],
    [{ pathThresholds: [{ pattern: "docs/../src/**", requireTests: false }] }, /"\.\." path segments/],
    [{ pathThresholds: [{ pattern: "!docs/**", requireTests: false }] }, /negation is not supported/],
    [{ pathThresholds: [{ pattern: "docs/[a-z]/**", requireTests: false }] }, /character classes/],
    [{ pathThresholds: [{ pattern: "{docs,src}/**", requireTests: false }] }, /brace expansion/],
    [{ pathThresholds: [{ pattern: "docs/***", requireTests: false }] }, /"\*\*\*" is not a glob/],
    [{ pathThresholds: [{ pattern: "docs//**", requireTests: false }] }, /empty path segments/],
    [{ pathThresholds: [{ pattern: "docs/**" }] }, /neither "thresholds" nor "requireTests"/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: {} }] }, /neither "thresholds" nor "requireTests"/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: {} } }] }, /neither "thresholds" nor "requireTests"/],
    [{ pathThresholds: [{ pattern: "docs/**", requireTests: "no" }] }, /must be true or false/],
    [{ pathThresholds: [{ pattern: "docs/**", require_tests: false }] }, /Unknown pathThresholds\[0\] key/],
    [{ pathThresholds: [{ pattern: "docs/**", autoClose: true }] }, /never auto-closes/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: "big" }] }, /thresholds.*must be an object/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { generatedHeavy: { minLines: 1 } } }] },
      /Unknown pathThresholds\[0\]\.thresholds key "generatedHeavy"/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: { files: 0 } } }] }, /positive integer/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: { lines: 1.5 } } }] }, /positive integer/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: { lines: "800" } } }] }, /positive integer/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: { lines: Number.NaN } } }] }, /positive integer/],
    // large overridden past the inherited huge: inverted after inheritance.
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { large: { lines: 5000 } } }] },
      /large\.lines.*smaller than.*huge\.lines/],
    [{ pathThresholds: [{ pattern: "docs/**", thresholds: { heavyDeletions: { ratio: 0.5 } } }] },
      /ratio.*\[1, 1000\]/],
    // Duplicates, including after normalization.
    [{ pathThresholds: [
      { pattern: "docs/**", requireTests: false },
      { pattern: "docs/", requireTests: true },
    ] }, /Duplicate per-path pattern "docs\/\*\*"/],
    [{ pathThresholds: [
      { pattern: "./docs/**", requireTests: false },
      { pattern: "docs/**", requireTests: true },
    ] }, /Duplicate per-path pattern/],
  ];
  for (const [cfg, pattern] of bad)
    assert.throws(() => resolveConfig(cfg), (err: unknown) =>
      err instanceof ConfigError && pattern.test(err.message), JSON.stringify(cfg));
  // Explicitly restating the global values is a deliberate bucket split.
  assert.equal(resolveConfig({
    pathThresholds: [{ pattern: "docs/**", thresholds: { large: { files: 20, lines: 800 } } }],
  }).pathThresholds.length, 1);
});

// ---------------------------------------------------------------------- YAML

test("per-path: YAML rules (sequence of mappings, snake_case) match JSON", () => {
  const cfg = parseSignalGateYaml(`
path_thresholds:
  - pattern: "docs/**"
    require_tests: false
    thresholds:
      large: { files: 100, lines: 5000 }
      huge: { files: 200, lines: 10000 }
      heavy_deletions: { min_deletions: 5000, ratio: 4 }
  - pattern: "packages/core/**"
    require_tests: true
    thresholds:
      large:
        files: 5
        lines: 200
      huge: { files: 10, lines: 500 }
`);
  assert.deepEqual(cfg.pathThresholds, resolveConfig(monorepo).pathThresholds);
  const shape = pr([f("packages/core/src/a.ts", 300)]);
  assert.deepEqual(analyzePr(shape, cfg), analyzePr(shape, monorepo));

  // Flow-mapping items and the dash-alone form also parse.
  const flow = parseSignalGateYaml(
    'path_thresholds: [{ pattern: "docs/**", require_tests: false }]\n');
  assert.equal(flow.pathThresholds[0].requireTests, false);
  const dashAlone = parseSignalGateYaml(`
path_thresholds:
  -
    pattern: "docs/**"
    require_tests: false
`);
  assert.equal(dashAlone.pathThresholds[0].pattern, "docs/**");

  // Misaligned mapping keys are a line-numbered YAML error, not a guess.
  assert.throws(() => parseSignalGateYaml(`
path_thresholds:
  - pattern: "docs/**"
      require_tests: false
`), YamlError);
  // Bad rules in YAML fail closed at config validation.
  assert.throws(() => parseSignalGateYaml(`
path_thresholds:
  - pattern: "docs/**"
    require_test: false
`), ConfigError);
});

// ----------------------------------------------------------------------- CLI

test("per-path: CLI honours YAML rules, JSON explains buckets, bad config exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "osg-path-"));
  const input = join(dir, "pr.json");
  writeFileSync(input, JSON.stringify({
    title: "feat: core change without tests",
    body: goodBody,
    files: [{ filename: "packages/core/src/a.ts", additions: 300, deletions: 0 }],
  }));
  const config = join(dir, ".signal-gate.yml");
  writeFileSync(config, `
path_thresholds:
  - pattern: "packages/core/**"
    thresholds:
      large: { files: 5, lines: 200 }
      huge: { files: 10, lines: 500 }
`);
  const run = (args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: dir });

  const json = run([input, "--format", "json"]);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.stats.pathRules[0].pattern, "packages/core/**");
  assert.equal(parsed.stats.pathRules[0].countedFiles, 1);
  assert.ok(parsed.signals.some((s: { id: string }) => s.id === "large-diff"));

  const card = run([input]);
  assert.match(card.stdout, /Per-path rules applied: `packages\/core\/\*\*`/);
  assert.match(card.stdout, /per-path rule `packages\/core\/\*\*`/);

  writeFileSync(config, 'path_thresholds:\n  - pattern: "/abs/**"\n    require_tests: false\n');
  const bad = run([input]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /repo-relative/);
});
