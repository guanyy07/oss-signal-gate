import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzePr, codeownersFor, matchCodeownersPattern, parseCodeowners,
  parseSignalGateYaml, renderCard, resolveConfig,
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
const f = (filename: string, additions = 10, deletions = 0, status?: string): PrFile =>
  ({ filename, additions, deletions, ...(status ? { status } : {}) });
const ids = (p: PullRequestInput, cfg?: unknown) => analyzePr(p, cfg).signals.map((s) => s.id);
const sig = (p: PullRequestInput, cfg: unknown, id: string) =>
  analyzePr(p, cfg).signals.find((s) => s.id === id);

const constraints = {
  repoConstraints: {
    forbiddenPaths: ["vendor/**", "*.pem"],
    sensitivePaths: ["src/auth/**", ".github/workflows/**"],
    codeowners: true,
  },
};
const codeownersText = [
  "# default owners",
  "* @global-owner",
  "*.ts @ts-owner @org/ts-team",
  "/src/auth/ @security-team",
  "/src/auth/legacy @legacy-owner",
  "/src/auth/legacy/public",
  "docs/* docs@example.com # inline comment",
  "apps/ @apps-owner",
].join("\n");

// ---------------------------------------------------------------- opt-in only

test("repo constraints: absent/empty config is byte-identical to before", () => {
  const shapes: PullRequestInput[] = [
    pr([f("vendor/lib.js"), f("src/auth/login.ts"), f("key.pem")],
      { codeowners: codeownersText }),
    pr([f("src/a.ts")], { codeowners: "* @someone\n" }),
    pr([]),
  ];
  for (const shape of shapes) {
    const base = analyzePr(shape);
    for (const cfg of [undefined, {}, { repoConstraints: {} },
      { repoConstraints: { forbiddenPaths: [], sensitivePaths: [], codeowners: false } }]) {
      const got = analyzePr(shape, cfg);
      assert.equal(JSON.stringify(got), JSON.stringify(base));
      assert.equal(renderCard(shape, got), renderCard(shape, base));
      assert.ok(!("repoConstraints" in got.stats), "no stats key when unconfigured");
    }
  }
  // CODEOWNERS text alone does nothing: checking is opt-in via config.
  assert.ok(!ids(shapes[0]).includes("codeowners-review"));
});

test("repo constraints: resolved config is idempotent, patterns normalized", () => {
  const resolved = resolveConfig({
    repoConstraints: { forbiddenPaths: ["vendor/", "./secrets/**"], codeowners: true },
  });
  assert.deepEqual(resolved.repoConstraints.forbiddenPaths, ["vendor/**", "secrets/**"]);
  assert.deepEqual(resolveConfig(resolved), resolved);
});

// ------------------------------------------------------- forbidden / sensitive

test("forbidden paths: alert, names pattern and files, attention high", () => {
  const shape = pr([f("vendor/lib/util.js"), f("certs/key.pem"), f("src/a.ts"), f("test/a.test.ts")]);
  const got = sig(shape, constraints, "forbidden-paths");
  assert.equal(got?.severity, "alert");
  assert.match(got?.detail ?? "", /2 file\(s\) match forbidden path\(s\)/);
  assert.match(got?.detail ?? "", /`vendor\/\*\*`: `vendor\/lib\/util\.js`/);
  assert.match(got?.detail ?? "", /`\*\.pem`: `certs\/key\.pem`/);
  assert.equal(analyzePr(shape, constraints).attention, "high");
  assert.equal(analyzePr(shape, constraints).stats.repoConstraints?.forbiddenFiles, 2);
  // No hit, no signal (and *.pem does not match key.pem.bak).
  const clean = pr([f("src/a.ts"), f("key.pem.bak"), f("vendor2/lib.js"), f("test/a.test.ts")]);
  assert.ok(!ids(clean, constraints).includes("forbidden-paths"));
});

test("sensitive paths: warn, and overlap with forbidden/codeowners stacks", () => {
  const shape = pr([f("src/auth/login.ts"), f("test/login.test.ts")],
    { codeowners: codeownersText });
  const got = sig(shape, constraints, "sensitive-paths");
  assert.equal(got?.severity, "warn");
  assert.match(got?.detail ?? "", /`src\/auth\/\*\*`: `src\/auth\/login\.ts`/);
  assert.match(got?.detail ?? "", /does not check whether that review has happened/);
  // Same file is also owned: both signals fire, each with its evidence.
  assert.ok(ids(shape, constraints).includes("codeowners-review"));

  const overlap = pr([f("vendor/key.pem")]);
  const cfg = { repoConstraints: { forbiddenPaths: ["vendor/**"], sensitivePaths: ["**/*.pem"] } };
  assert.deepEqual(
    analyzePr(overlap, cfg).signals.filter((s) => s.id.endsWith("-paths")).map((s) => s.id),
    ["forbidden-paths", "sensitive-paths"]);
});

test("repo constraints: glob boundaries (anchoring, *, ?, basename, dir form)", () => {
  const cfg = {
    repoConstraints: {
      forbiddenPaths: ["src/gen/*.ts", "packages/cor?/**", "secrets/", "**/*.key"],
    },
  };
  const hits = pr([
    f("src/gen/a.ts"),            // * within one segment
    f("packages/core/a.ts"),      // ? one char
    f("secrets/prod.txt"),        // secrets/ == secrets/**
    f("deep/nested/key.key"),     // **/ crosses directories
    f("top.key"),                 // **/ also matches zero directories
  ]);
  assert.equal(analyzePr(hits, cfg).stats.repoConstraints?.forbiddenFiles, 5);
  const misses = pr([
    f("src/gen/deep/b.ts"),       // * must not cross /
    f("packages/cor/a.ts"),       // ? needs a character
    f("app/secrets/prod.txt"),    // secrets/ is anchored at the root
    f("secrets2/prod.txt"),       // prefix lookalike
    f("secrets"),                 // the directory name itself is not under secrets/**
    f("src/gen/a.tsx"),           // extension lookalike
  ]);
  assert.ok(!ids(misses, cfg).includes("forbidden-paths"));
  // Path normalization for matching, like per-path rules; case stays sensitive.
  const normalized = pr([f("./secrets/a.txt"), f("secrets\\b.txt"), f("Secrets/c.txt")]);
  assert.equal(analyzePr(normalized, cfg).stats.repoConstraints?.forbiddenFiles, 2);
});

test("repo constraints: generated, renamed, deleted, and bot files still count", () => {
  const shape = pr([
    f("vendor/package-lock.json", 5000),              // generated
    f("vendor/moved.js", 0, 0, "renamed"),            // pure rename into vendor/
    f("vendor/old.js", 0, 50, "removed"),             // deletion
  ]);
  assert.equal(analyzePr(shape, constraints).stats.repoConstraints?.forbiddenFiles, 3);
  assert.ok(ids(shape, constraints).includes("forbidden-paths"));
  // Bots are not exempt from policy, unlike deps-changed.
  const bot = pr([f("vendor/lib.js")], { user: { login: "dependabot[bot]", type: "Bot" } });
  assert.equal(sig(bot, constraints, "forbidden-paths")?.severity, "alert");
  // ignorePaths still wins over every file-based signal, constraints included.
  const ignored = { ...constraints, ignorePaths: ["vendor/**"] };
  assert.ok(!ids(pr([f("vendor/lib.js")]), ignored).includes("forbidden-paths"));
});

test("repo constraints: newcomer-friendly never softens risk/policy signals", () => {
  const shape = pr(
    [f("vendor/lib.js"), f("src/auth/login.ts"), f("test/login.test.ts")],
    { author_association: "FIRST_TIME_CONTRIBUTOR", codeowners: codeownersText });
  const got = analyzePr(shape, constraints);
  assert.equal(got.stats.newcomer, true);
  assert.equal(got.signals.find((s) => s.id === "forbidden-paths")?.severity, "alert");
  assert.equal(got.signals.find((s) => s.id === "sensitive-paths")?.severity, "warn");
  assert.equal(got.signals.find((s) => s.id === "codeowners-review")?.severity, "info");
});

test("repo constraints: disableSignals turns each signal off individually", () => {
  const shape = pr([f("vendor/lib.js"), f("src/auth/login.ts")],
    { codeowners: codeownersText });
  const cfg = { ...constraints, disableSignals: ["forbidden-paths", "codeowners-review"] };
  const got = ids(shape, cfg);
  assert.ok(!got.includes("forbidden-paths") && !got.includes("codeowners-review"));
  assert.ok(got.includes("sensitive-paths"), "other constraint signals remain");
});

// ------------------------------------------------------------------ CODEOWNERS

test("codeowners: owner review signal groups files by last-match owners", () => {
  const shape = pr([
    f("src/auth/login.ts"),        // /src/auth/ beats *.ts and *
    f("src/util.ts"),              // *.ts beats *
    f("README.md"),                // * default
    f("src/auth/legacy/public/x.ts"), // un-owned by the bare pattern line
    f("test/a.test.ts"),
  ], { codeowners: codeownersText });
  const got = sig(shape, constraints, "codeowners-review");
  assert.equal(got?.severity, "info");
  assert.match(got?.detail ?? "", /`@security-team`: `src\/auth\/login\.ts`/);
  assert.match(got?.detail ?? "", /`@ts-owner`, `@org\/ts-team`: `src\/util\.ts`, `test\/a\.test\.ts`/);
  assert.match(got?.detail ?? "", /`@global-owner`: `README\.md`/);
  assert.ok(!(got?.detail ?? "").includes("legacy/public"), "un-owned path is not listed");
  assert.match(got?.detail ?? "", /does not check whether that review has happened/);
  const stats = analyzePr(shape, constraints).stats.repoConstraints;
  assert.equal(stats?.codeownersFiles, 4);
  assert.deepEqual(stats?.codeownersOwners,
    ["@security-team", "@ts-owner", "@org/ts-team", "@global-owner"]);
  assert.equal(stats?.codeownersMissing, false);
  assert.deepEqual(stats?.codeownersInvalidLines, []);
});

test("codeowners: missing file is a warn, empty file is a silent pass", () => {
  const shape = pr([f("src/a.ts"), f("test/a.test.ts")]);
  for (const extra of [{}, { codeowners: null }]) {
    const got = sig(pr(shape.files, extra), constraints, "codeowners-review");
    assert.equal(got?.severity, "warn");
    assert.match(got?.detail ?? "", /no CODEOWNERS file was supplied\/found/);
    assert.match(got?.detail ?? "", /this is not a pass/);
    assert.equal(analyzePr(pr(shape.files, extra), constraints)
      .stats.repoConstraints?.codeownersMissing, true);
  }
  const empty = pr(shape.files, { codeowners: "# nothing owned yet\n" });
  assert.ok(!ids(empty, constraints).includes("codeowners-review"));
  assert.equal(analyzePr(empty, constraints).stats.repoConstraints?.codeownersFiles, 0);
});

test("codeowners: invalid line invalidates the whole file, like GitHub", () => {
  const shape = pr([f("src/a.ts"), f("test/a.test.ts")], {
    codeowners: "*.ts @ts-owner\n!src/secret.ts @nobody\nsrc/ @team\n",
  });
  const got = sig(shape, constraints, "codeowners-review");
  assert.equal(got?.severity, "warn");
  assert.match(got?.title ?? "", /invalid/);
  assert.match(got?.detail ?? "", /line\(s\) 2/);
  assert.equal(analyzePr(shape, constraints).stats.repoConstraints?.codeownersFiles, 0);
  assert.deepEqual(analyzePr(shape, constraints)
    .stats.repoConstraints?.codeownersInvalidLines, [2]);

  const badOwner = parseCodeowners("src/ not-an-owner\n");
  assert.deepEqual(badOwner.invalidLines, [1]);
  const good = parseCodeowners("# comment\n\n*.go docs@example.com # note\n/apps/github\n");
  assert.deepEqual(good.invalidLines, []);
  assert.deepEqual(good.rules.map((r) => [r.pattern, r.owners, r.line]), [
    ["*.go", ["docs@example.com"], 3],
    ["/apps/github", [], 4],
  ]);
});

test("codeowners: pattern semantics (anchoring, dirs, last match, literals)", () => {
  const m = matchCodeownersPattern;
  // GitHub's documented examples.
  assert.ok(m("*", "deeply/nested/file.txt"));
  assert.ok(m("*.js", "src/app.js") && !m("*.js", "src/app.ts"));
  assert.ok(m("/build/logs/", "build/logs/a.txt"));
  assert.ok(m("/build/logs/", "build/logs/sub/a.txt"));
  assert.ok(!m("/build/logs/", "x/build/logs/a.txt"));
  assert.ok(m("docs/*", "docs/getting-started.md"));
  assert.ok(!m("docs/*", "docs/build-app/troubleshooting.md"));
  assert.ok(m("docs/*/", "docs/build-app/troubleshooting.md"), "trailing slash recurses");
  assert.ok(m("apps/", "services/apps/web/index.ts"), "apps/ floats to any depth");
  assert.ok(!m("apps/", "apps"), "directory pattern needs a file under it");
  assert.ok(m("/docs/", "docs/a/b.md") && !m("/docs/", "x/docs/a.md"));
  // Directory match owns contents; ** segment; middle slash anchors.
  assert.ok(m("/apps/github", "apps/github/src/main.js"));
  assert.ok(m("**/logs", "build/logs/a.txt") && m("**/logs", "logs/a.txt"));
  assert.ok(m("a/**/b", "a/b") && m("a/**/b", "a/x/y/b") && !m("a/**/b", "a/x/y/c"));
  assert.ok(m("build/logs/", "build/logs/a.txt") && !m("build/logs/", "x/build/logs/a.txt"));
  assert.ok(m("docs/**", "docs/a/b.md") && !m("docs/**", "x/docs/a.md") && !m("docs/**", "docs"));
  assert.ok(m("**/*.md", "README.md") && m("**/*.md", "docs/a.md"));
  assert.ok(m("src/*.ts", "src/a.ts") && !m("src/*.ts", "src/sub/a.ts"));
  // Unsupported gitignore features are literal, never ranges/negation.
  assert.ok(m("docs/[a].md", "docs/[a].md") && !m("docs/[a].md", "docs/a.md"));
  assert.ok(!m("!docs/**", "docs/a.md"));
  // Case-sensitive, like GitHub.
  assert.ok(!m("/Docs/", "docs/a.md"));

  // Last match wins; owners are not merged; bare pattern un-owns.
  const { rules } = parseCodeowners("* @global\n*.js @js\n/apps/ @octocat\n/apps/github\n");
  assert.deepEqual(codeownersFor("src/a.js", rules), ["@js"]);
  assert.deepEqual(codeownersFor("apps/web/a.js", rules), ["@octocat"]);
  assert.deepEqual(codeownersFor("apps/github/a.js", rules), []);
  assert.deepEqual(codeownersFor("other/a.txt", rules), ["@global"]);
  assert.equal(codeownersFor("a.txt", parseCodeowners("*.js @js\n").rules), undefined);
});

// ------------------------------------------------------------------ validation

test("repo constraints: invalid config is an error, never silently ignored", () => {
  const bad: Array<[unknown, RegExp]> = [
    [{ repoConstraints: "vendor/**" }, /must be an object/],
    [{ repoConstraints: { forbidden: ["vendor/**"] } }, /Unknown repoConstraints key "forbidden"/],
    [{ repoConstraints: { codeownersPaths: ["src/**"] } }, /Unknown repoConstraints key/],
    [{ repoConstraints: { autoClose: true } }, /never auto-closes/],
    [{ repoConstraints: { forbiddenPaths: "vendor/**" } }, /must be an array/],
    [{ repoConstraints: { forbiddenPaths: [""] } }, /non-empty glob/],
    [{ repoConstraints: { forbiddenPaths: [42] } }, /non-empty glob/],
    [{ repoConstraints: { forbiddenPaths: ["/vendor/**"] } }, /repo-relative/],
    [{ repoConstraints: { sensitivePaths: ["../secrets/**"] } }, /"\.\." path segments/],
    [{ repoConstraints: { forbiddenPaths: ["!vendor/**"] } }, /negation is not supported/],
    [{ repoConstraints: { forbiddenPaths: ["vendor/[a-z]/**"] } }, /character classes/],
    [{ repoConstraints: { sensitivePaths: ["{src,lib}/**"] } }, /brace expansion/],
    [{ repoConstraints: { forbiddenPaths: ["vendor/***"] } }, /"\*\*\*" is not a glob/],
    [{ repoConstraints: { forbiddenPaths: ["vendor//**"] } }, /empty path segments/],
    [{ repoConstraints: { codeowners: "yes" } }, /must be true or false/],
    // Duplicates, including after normalization.
    [{ repoConstraints: { forbiddenPaths: ["vendor/**", "vendor/"] } },
      /Duplicate pattern "vendor\/\*\*"/],
    [{ repoConstraints: { sensitivePaths: ["./src/auth/**", "src/auth/**"] } },
      /Duplicate pattern/],
  ];
  for (const [cfg, pattern] of bad)
    assert.throws(() => resolveConfig(cfg), (err: unknown) =>
      err instanceof ConfigError && pattern.test(err.message), JSON.stringify(cfg));
  // The same pattern in both lists is deliberate overlap, allowed.
  assert.equal(resolveConfig({
    repoConstraints: { forbiddenPaths: ["src/auth/**"], sensitivePaths: ["src/auth/**"] },
  }).repoConstraints.forbiddenPaths.length, 1);
  // New signal ids are known to disableSignals; typos still error.
  assert.deepEqual(resolveConfig({
    disableSignals: ["forbidden-paths", "sensitive-paths", "codeowners-review"],
  }).disableSignals.length, 3);
  assert.throws(() => resolveConfig({ disableSignals: ["forbidden-path"] }), ConfigError);
});

// ------------------------------------------------------------------------ YAML

test("repo constraints: YAML snake_case matches JSON", () => {
  const cfg = parseSignalGateYaml(`
repo_constraints:
  forbidden_paths: ["vendor/**", "*.pem"]
  sensitive_paths:
    - "src/auth/**"
    - ".github/workflows/**"
  codeowners: true
`);
  assert.deepEqual(cfg.repoConstraints, resolveConfig(constraints).repoConstraints);
  const shape = pr([f("vendor/lib.js")], { codeowners: codeownersText });
  assert.deepEqual(analyzePr(shape, cfg), analyzePr(shape, constraints));
  assert.throws(() => parseSignalGateYaml("repo_constraints:\n  forbidden_path: []\n"),
    ConfigError);
});

// ------------------------------------------------------------------------- CLI

test("repo constraints: CLI --codeowners, fail-on alert, bad config exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "osg-repo-"));
  const input = join(dir, "pr.json");
  writeFileSync(input, JSON.stringify({
    title: "feat: touch vendor and auth",
    body: goodBody,
    files: [
      { filename: "vendor/lib.js", additions: 5, deletions: 0 },
      { filename: "src/auth/login.ts", additions: 5, deletions: 0 },
      { filename: "test/login.test.ts", additions: 5, deletions: 0 },
    ],
  }));
  writeFileSync(join(dir, ".signal-gate.yml"), `
repo_constraints:
  forbidden_paths: ["vendor/**"]
  sensitive_paths: ["src/auth/**"]
  codeowners: true
`);
  const owners = join(dir, "CODEOWNERS");
  writeFileSync(owners, codeownersText);
  const run = (args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: dir });

  const json = run([input, "--format", "json", "--codeowners", owners]);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed.signals.map((s: { id: string }) => s.id),
    ["forbidden-paths", "sensitive-paths", "codeowners-review"]);
  assert.equal(parsed.stats.repoConstraints.forbiddenFiles, 1);
  assert.equal(parsed.stats.repoConstraints.codeownersMissing, false);

  // Forbidden is an alert: --fail-on alert trips, card still printed.
  const tripped = run([input, "--codeowners", owners, "--fail-on", "alert"]);
  assert.equal(tripped.status, 1);
  assert.match(tripped.stdout, /Forbidden paths touched/);

  // Enabled but no CODEOWNERS supplied: warn, not a silent pass.
  const missing = run([input]);
  assert.equal(missing.status, 0);
  assert.match(missing.stdout, /CODEOWNERS check could not run/);

  assert.equal(run([input, "--codeowners", join(dir, "nope")]).status, 2);
  writeFileSync(join(dir, ".signal-gate.yml"),
    'repo_constraints:\n  forbidden_paths: ["/abs/**"]\n');
  const bad = run([input, "--codeowners", owners]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /repo-relative/);
});

// ------------------------------------------------------- renames: both ends
// Moving a file OUT of a forbidden/sensitive/owned path touches that
// path just as deleting it would; only the new path used to be checked,
// so a rename to a clean path escaped every constraint.

test("repo constraints: renaming out of a forbidden/sensitive path still fires", () => {
  const movedOut = pr([{
    filename: "src/parser.js", previous_filename: "vendor/parser.js",
    additions: 0, deletions: 0, status: "renamed",
  }]);
  const forbidden = sig(movedOut, constraints, "forbidden-paths");
  assert.equal(forbidden?.severity, "alert");
  assert.match(forbidden?.detail ?? "", /vendor\/parser\.js → src\/parser\.js/);
  assert.equal(analyzePr(movedOut, constraints).stats.repoConstraints?.forbiddenFiles, 1);

  const authMoved = pr([{
    filename: "src/login.ts", previous_filename: "src/auth/login.ts",
    additions: 0, deletions: 0, status: "renamed",
  }]);
  assert.equal(sig(authMoved, constraints, "sensitive-paths")?.severity, "warn");
  assert.equal(analyzePr(authMoved, constraints).stats.repoConstraints?.sensitiveFiles, 1);

  // A rename hitting two forbidden patterns (one per end) is one file,
  // reported once — not double-counted in the stats.
  const bothEnds = pr([{
    filename: "key.pem", previous_filename: "vendor/key.txt",
    additions: 0, deletions: 0, status: "renamed",
  }]);
  assert.equal(analyzePr(bothEnds, constraints).stats.repoConstraints?.forbiddenFiles, 1);
  assert.match(sig(bothEnds, constraints, "forbidden-paths")?.detail ?? "",
    /1 file\(s\) match forbidden/);

  // A copy out of vendor/ leaves the original in place: no hit.
  const copied = pr([{
    filename: "src/parser.js", previous_filename: "vendor/parser.js",
    additions: 100, deletions: 0, status: "copied",
  }]);
  assert.ok(!ids(copied, constraints).includes("forbidden-paths"));
});

test("codeowners: a rename needs review from both the old and new owners", () => {
  const owners = "/src/ @core-team\n/src/auth/ @auth-team\n";
  const moved = pr([{
    filename: "src/login.ts", previous_filename: "src/auth/login.ts",
    additions: 0, deletions: 0, status: "renamed",
  }], { codeowners: owners });
  const got = analyzePr(moved, constraints);
  const review = got.signals.find((s) => s.id === "codeowners-review");
  assert.match(review?.detail ?? "", /@auth-team/);
  assert.match(review?.detail ?? "", /@core-team/);
  // One file, listed under both owner groups, counted once.
  assert.equal(got.stats.repoConstraints?.codeownersFiles, 1);
  assert.deepEqual(got.stats.repoConstraints?.codeownersOwners,
    ["@auth-team", "@core-team"]);

  // Same owners on both ends: listed once, not duplicated.
  const within = pr([{
    filename: "src/auth/session.ts", previous_filename: "src/auth/login.ts",
    additions: 0, deletions: 0, status: "renamed",
  }], { codeowners: owners });
  const withinGot = analyzePr(within, constraints);
  assert.equal(withinGot.stats.repoConstraints?.codeownersFiles, 1);
  assert.deepEqual(withinGot.stats.repoConstraints?.codeownersOwners, ["@auth-team"]);
  const detail = withinGot.signals.find((s) => s.id === "codeowners-review")?.detail ?? "";
  assert.equal(detail.split("src/auth/login.ts → src/auth/session.ts").length - 1, 1);

  // Renaming into an un-owned path does not shed the old owners.
  const shed = pr([{
    filename: "misc/login.ts", previous_filename: "src/auth/login.ts",
    additions: 0, deletions: 0, status: "renamed",
  }], { codeowners: owners });
  assert.deepEqual(
    analyzePr(shed, constraints).stats.repoConstraints?.codeownersOwners,
    ["@auth-team"]);
});
