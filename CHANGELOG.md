# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.1.0] - Unreleased (npm publish pending Trusted Publishing setup; npm latest is 1.0.2)

### Added

- `tests-removed` signal (warn/info): test files deleted or
  gutted/shrunk (additions at most a quarter of deletions per file;
  the loss threshold is aggregate, so spreading the gutting across
  many files counts like deleting many small files) with a net
  test-line loss at/above `thresholds.testsRemoved.minLines`
  (default 50; YAML
  `tests_removed.min_lines`) after offsetting added test lines — so
  moving tests, migrating frameworks, and replacing obsolete tests
  stay quiet, and fixture/testdata churn is excluded. Warn when
  surviving code changed in the same PR (deleting the tests that cover
  a change is how a failing check gets made to look green, and it
  previously read as "tests touched", i.e. as evidence for the PR: a
  code change plus a deleted 120-line test file produced low
  attention and no signals); info when no live code changed (feature
  removal taking its tests with it) and for first-time contributors.
  The warn form subsumes `code-without-tests` instead of
  double-warning, and deleted test files no longer satisfy
  `code-without-tests`, count as verification for `no-verification`,
  or make a test-deletion PR read as `tests-only`. Turn it off via
  `disableSignals` as usual.
- GitHub Actions annotations (`--format github`, library
  `renderGithubAnnotations` / `renderBatchGithubAnnotations`, Action
  `output: annotations`): alert signals become `::error`, warn
  `::warning`, info `::notice`, so signals land in the Actions log /
  PR checks UI without scraping the job summary. At most 10
  annotations per severity (GitHub's per-step display limit; shared
  across the whole queue in batch mode), overflow counted in one
  trailing summary `::notice` instead of being silently dropped by
  the runner; a clean PR (or all-clean batch) emits one `::notice`.
  Batch annotation titles carry the PR label, input errors become
  `::error`, and all untrusted text is workflow-command-escaped
  (`%`, CR, LF, plus `:`/`,` in titles) so a PR cannot forge
  annotations. Annotation level reflects the signal's own severity,
  never `--fail-on`; exit codes are identical in every format.
  Default Markdown/JSON output is unchanged.
- Batch triage (`batch` subcommand, library `analyzeBatch` /
  `renderBatchSummary`): rank a queue of PRs instead of carding one at
  a time. Inputs are multiple PR JSON files and/or `-` for NDJSON on
  stdin (one PR object per line, mixable with files, at most once).
  Every PR runs the identical single-PR analysis under the identical
  config loading (`--config` / auto-discovery / `--no-config`;
  `--gitattributes`/`--codeowners` apply to the whole queue as
  base-branch files, `contributorHistory` stays per-PR), and the
  ranking is a deterministic ordering over existing outputs — attention,
  then highest severity, alert/warn counts, counted diff size, then
  input order — with no composite score; info signals (incl. `first-pr`
  history context) never move a PR up the queue. Default output is a
  Markdown table (rank, PR source/`#number`, escaped title, attention
  and top severity, key signals with counts, counted size, suggested
  next step); `--format json` gives `{ total, analyzed, errors,
  byAttention, results }` with each PR's full single-PR `analysis`.
  `--fail-on` exits 1 when any PR trips it (summary still printed).
  Unreadable/invalid inputs become unranked error rows with source and
  reason — never silently dropped — and exit 2, taking precedence over
  `--fail-on`'s 1; zero PRs is an error, not an empty table. Single-PR
  API and output are unchanged.
- Contributor-history signals (`contributorHistory` / YAML
  `contributor_history`, opt-in, default off): `first-pr` (info) when
  history shows the author's first PR in this repository, and
  `first-pr-large-diff` (info) when a diff over the large-diff bar
  arrives with zero prior merged PRs here. The stance is deliberate:
  being new is not a negative signal — both are info-only, never raise
  severity or attention, and size/risk signals judge everyone
  identically; history changes the suggested response (welcome, guide,
  help split), not the bar. No "new account" alarm and no "trusted
  contributor" badge; account age is stated as a plain fact when
  supplied. The Action fetches history only with its new
  `contributor-history: true` input (Search API counts of prior /
  prior-merged PRs, `created:<PR created_at>` so this PR never counts
  itself, plus account age; indexing lag noted in the README);
  CLI/library input is a `contributorHistory` object
  (`priorPrs`/`priorMergedPrs`/`firstPr`/`accountAgeDays`, all
  optional, counts authoritative over the flag, unknown never guessed).
  Bots and insider associations (OWNER/MEMBER/COLLABORATOR) are exempt.
  Enabled but no usable data warns (`contributor-history-unavailable`)
  instead of silently passing, and JSON adds `stats.contributorHistory`
  when enabled. With history off, output is byte-identical to before,
  even if history data is present in the input.
- Repo constraint checks (`repoConstraints` / YAML `repo_constraints`,
  opt-in, default off): `forbiddenPaths` globs alert
  (`forbidden-paths`) and `sensitivePaths` globs warn
  (`sensitive-paths`), naming the pattern and files hit. Constraints
  judge every visible file — generated, pure-rename, and deleted files
  included — because the constraint is about the path, not review
  volume; `ignorePaths` still wins. Risk/policy signals: newcomer
  softening and the bot exemption never apply. Strict validation like
  per-path rules (unknown fields, invalid globs, duplicates within a
  list are errors; overlap between lists is allowed).
- CODEOWNERS owner-review routing (`repoConstraints.codeowners: true`):
  the Action loads CODEOWNERS from the PR base branch in GitHub's
  search order (`.github/`, root, `docs/`; CLI `--codeowners`, library
  `codeowners` text field) and the card lists which owners should
  review the touched paths (`codeowners-review`, info) — without
  claiming review happened or that owners have write access. Real
  GitHub-flavour parsing: comments (incl. inline), `@user`/`@org/team`/
  email owners, last matching rule wins, bare pattern un-owns,
  any-depth vs root-anchored patterns, directory recursion, and the
  `docs/*` direct-files-only rule; `!` negation, `[...]` ranges, and
  `\#` escaping are unsupported as on GitHub. An invalid line makes
  the whole file invalid (as on GitHub) and a missing file warns, so
  an enabled check that did not run is never a silent pass. JSON adds
  `stats.repoConstraints` when constraints are configured. With no
  repo constraints configured, output is byte-identical to before.
- Per-path thresholds for monorepos (`pathThresholds` / YAML
  `path_thresholds`): glob rules give directories their own
  `large`/`huge`/`heavyDeletions` thresholds and `requireTests` setting
  (unset fields inherit the globals). Each counted file joins the bucket
  of its most specific matching rule (longest literal prefix, then most
  literal characters, then fewest wildcards, then declaration order) or
  the default bucket, and `large-diff`/`huge-diff`, `heavy-deletions`,
  and `code-without-tests` judge per bucket instead of on the PR total —
  lenient `docs/**`, strict `packages/core/**`. Any touched test file
  satisfies every bucket. `ignorePaths` and generated/`linguist-generated`
  exclusion run first, so generated handling is not duplicated per path;
  CI/binary/deps signals are unchanged. Strict validation: absolute/`..`
  patterns, negation, character classes, brace expansion, duplicate
  patterns, unknown fields, and no-override rules are config errors. The
  card lists applied buckets, signal details name the bucket that fired,
  and JSON adds `stats.pathRules` (effective thresholds per bucket,
  unused rules included). Opt-in: with no rules configured, output is
  byte-identical to before. The YAML subset now also parses sequences of
  mappings, which the rule list needs.
- `.gitattributes` `linguist-generated` awareness: paths the repo marks
  generated count as generated (last matching rule wins; gitignore-style
  patterns incl. character classes; `-linguist-generated`/`=false`
  overrides the built-in heuristic, `!…` falls back to it). The Action
  and `--gitattributes` read it from the PR base branch, never the head,
  so a PR cannot mark its own code generated; CI/binary signals still
  see every file. Library input: `gitattributes` text field.
- `.signal-gate.yml`: rules externalized in YAML (zero-dependency subset
  parser with line-numbered errors; snake_case keys). CLI auto-loads it
  ahead of `.oss-signal-gate.json`; the Action auto-discovers it on the
  PR base branch. See `examples/signal-gate.yml`.
- Newcomer-friendly thresholds (`newcomerFriendly`, default true): for
  `FIRST_TIME_CONTRIBUTOR`/`FIRST_TIMER`/`NONE` authors, process nags
  soften (warn→info, info nags suppressed) while risk signals (size, CI,
  binary, deps) are unchanged. `stats.newcomer` reports when applied.
- Action `output: summary|json` input (default summary). Summary/JSON in
  the job summary remain the only output surfaces.

### Changed

- Restraint is now enforced, not just documented: config keys
  (`autoClose`, `autoLabel`, `comment`, `llm`, `aiDetection`, …) and CLI
  flags (`--comment`, `--auto-close`, `--label`) are hard errors.
  Signal-gate never auto-closes, comments, labels, or uses an LLM to
  judge PR claims (`no-verification` is a presence check only, and now
  says so). Card footer updated accordingly; sticky-comment roadmap
  item dropped.

### Fixed

- `tests-removed` no longer misses a test file renamed out of the
  test path and gutted in the move: judging only the new path,
  `test/parser.test.ts` → `src/parser.check.ts` (+1/-200) alongside a
  code change produced a clean, low-attention card (a token surviving
  test even suppressed `code-without-tests`), while the identical loss
  spelled as delete + re-add warned. An edited rename reports its
  deletions, so the line threshold now applies to them exactly as
  deleting the test file would, and additions in the non-test
  destination do not offset the loss. A pure rename still reports no
  deletions to threshold, renames that stay test files are judged as
  gutted once (never double-counted), fixture/testdata renames stay
  excluded, a copy is not a removal, and `ignorePaths` still wins.
- `ignorePaths` patterns are now normalized and validated like every
  other config glob list (`pathThresholds`, `repoConstraints`); it was
  the one list that skipped that step, so spellings a maintainer
  plausibly writes — `./dist/**`, `dist\**`, ` dist/** ` — silently
  matched nothing and the PR still read as a huge diff, with no error
  to explain why the ignore rule did not apply. Those spellings now
  normalize to `dist/**` (as does `dist/`), file paths are normalized
  for matching the same way, and forms the dialect cannot express
  (`/dist/**`, `!dist/**`, `dist/[a-z]*.js`, `{dist,build}/**`,
  `dist/***`, `dist//**`, `../dist/**`) are config errors instead of
  dead rules.
- `Jenkinsfile` and `CODEOWNERS` are categorized as infra, not code.
  Both are extensionless repo-governance files, and every other CI
  file already escaped `code-without-tests` by being config by
  extension — so a Jenkinsfile-only PR double-warned
  (`ci-workflow-changed` + `code-without-tests`, high attention) and a
  CODEOWNERS-only PR warned `code-without-tests`, as if either were
  product code needing unit tests. Real code changed alongside either
  still demands tests exactly as before.
- `tests-removed` no longer misses gutting spread across files: the
  per-file "gutted" test required each file's own net loss to reach
  `thresholds.testsRemoved.minLines`, so deleting 25 lines from each
  of six surviving test files alongside a code change produced a
  clean, low-attention card (the shrunk files even counted as "tests
  touched"), while the same 150 lines from one file — or six deleted
  files — warned. The threshold now applies to the aggregate net
  loss as documented; per-file refactors whose additions keep pace
  (more than a quarter of deletions) still stay quiet, and added test
  lines still offset the loss.
- Malformed identity fields no longer crash `analyzePr`: a non-string
  `author_association`, `user.login`, or `user.type` from a library
  caller (and a null PR object) previously threw a `TypeError`, while
  title/body/files were already tolerated. They now read as unknown
  author/bot status, consistent with the rest of the input handling.
- `binary-files` now judges both ends of a rename, like the other
  path-identity signals: renaming `tools/helper.exe` to
  `tools/helper.dat` (or `logo.png` to `logo.txt`) previously produced
  a clean, low-attention card, because only the new path's extension
  was checked and a pure rename counts as no review volume — binary
  content does not become reviewable by changing its extension.
  Severity is judged per end: a fixture executable renamed out of the
  fixtures stays info, while a shipped executable renamed into the
  fixtures still warns, exactly as deleting it would.
  `stats.binaryFiles` counts these renames too.
- Renames are judged on both paths (`previous_filename`, previously
  ignored): path-identity signals — `ci-workflow-changed`,
  `deps-changed`, `forbidden-paths`, `sensitive-paths`, and CODEOWNERS
  owner review — now check the old path as well as the new one.
  Renaming `.github/workflows/ci.yml` to `ci.yml.disabled` disables CI
  exactly like deleting it, but produced no signal at all (low
  attention, clean card); likewise moving a file out of a
  forbidden/sensitive path escaped the constraint, moving it out of an
  owned directory shed its CODEOWNERS, and a pure rename into/out of
  a dependency manifest (`package.json` ↔ `package.json.bak`) was
  invisible. Details now show renames as `old → new`; CODEOWNERS lists
  both ends' owners with the file counted once. A copy
  (`status: "copied"`) is not a removal from the old path and does not
  fire, ordinary module moves stay quiet, and `ignorePaths` still wins
  over both ends. Volume signals are unchanged: a pure rename reports
  no line count, so `tests-removed` still cannot apply its line
  threshold to a test file renamed out of the test path (known
  limitation; `code-without-tests` still fires when code changed
  alongside). The CLI rejects a malformed `previous_filename`/`status`
  instead of silently dropping the old-path checks.
- Prose documentation with a test-shaped path (`docs/parser.test.md`,
  `test/README.md`) is categorized as docs, not tests: it no longer
  suppresses `code-without-tests` (or the verification check) for a code
  change accompanied only by documentation. Prose under
  `fixtures/`/`testdata/`/`__mocks__/` remains test data, and golden
  `.txt` files under test paths remain tests.
- Pure-rename PRs (zero line changes) no longer read as a huge untested
  diff; they are excluded from counted stats (`stats.renamedFiles`), while
  renames with edits still count and renaming into `.github/workflows/`
  still fires `ci-workflow-changed`.
- Pure code deletions no longer trigger `code-without-tests`.
- Lockfile/generated/pure-rename-only PRs no longer get
  description/verification/linked-issue nagging.
- Concise CJK descriptions count double toward `minBodyLength` instead of
  being judged empty by raw character count.
- Executables under test/fixture paths are `binary-files` info, not warn.
- `generated-heavy` and `heavy-deletions` thresholds are configurable
  (`thresholds.generatedHeavy.minLines`/`minShare`,
  `thresholds.heavyDeletions.minDeletions`/`ratio`), with the same strict
  validation as the size thresholds; signal details state the threshold
  that fired. Defaults unchanged (500 lines/80%, 200 deletions/4x).
- Asset/binary/data-only PRs (screenshot, SVG icon, CSV) no longer warn
  `code-without-tests`; `bun.lockb` counts as a generated lockfile.
- `ci-workflow-changed` precision: a README under `.github/workflows/` is
  docs, not CI (only top-level `.yml`/`.yaml` runs); Bitbucket Pipelines,
  Buildkite and `.gitlab/ci/` includes now count as CI.
- "latest"/"unchecked" no longer count as a verification note, and a bare
  "fixes the bug" no longer counts as a linked issue (the keyword needs a
  `#123`/URL/`owner/repo#123` target; `GH-123` autolinks count).
- Untouched template checkboxes (`- [ ] I have tested...`) are boilerplate
  and no longer make an empty description look filled; checked boxes count.
- Ignore-glob matching is a polynomial DP match instead of a translated
  regex: `a*a*a*a*b` against a long filename backtracked exponentially.
- Non-finite/negative line counts from library callers are clamped instead
  of poisoning stats; revert/merge/release titles and self-hosted bot
  accounts (renovate-bot, dependabot as plain users) skip description
  nagging while keeping risk signals.
- `VERSION` now matches `package.json` (was stale at 1.0.0); a test pins it.
- Real-corpus round 2 (15 more PRs from ripgrep, rails, react, junit5,
  home-assistant, godot, first-contributions, kubernetes, laravel;
  fixture now 34 cases, second round carrying `author_association`)
  found four false positives, all fixed: `go.work.sum` is generated like
  `go.sum` (a kubernetes vendor bump warned `code-without-tests` on it;
  `go.work` is a deps manifest); any `*.gradle(.kts)` build script and
  the `gradlew`/`mvnw` wrappers are infra, not code demanding tests
  (`build.gradle` stays deps); `requirements_test.txt` /
  `test-requirements.txt` are deps manifests, not test files (a bot bump
  read as `tests-only`); and `empty-description` on a docs-only PR is
  info, not warn (a two-line link fix read as medium attention).
  Deliberately unchanged, now pinned by corpus cases: a bot bumping a
  GitHub Action still warns `ci-workflow-changed`, and `vague-title`
  stays suppressed for newcomer associations.

### Added

- `npm run demo`: reproduces every README example card from `examples/`
  (run in CI so docs cannot drift). README gains a category comparison
  table and a performance section.
- `npm run bench`: synthetic 10/200/3,000-file core benchmark. Ignore-glob
  matching is compiled once per analysis instead of per file.

## [1.0.1] - 2026-12-31

- Fix `npx github:...` installs (add `prepare` build); correct README install instructions (not on npm yet).

## [1.0.0] - 2026-12-31

First stable release. The signal set, config schema, CLI flags, and exit
codes are now covered by semantic versioning.

Validated against 47 real PRs (29 merged + 18 closed-unmerged) from
express, Flask, GitHub CLI, Vite, Django, and Node.js; the fixes below
come from false positives found in that corpus. A curated anonymized
subset ships as `test/fixtures/real-prs.json` regression fixture.

### Added

- `deps-changed` (info): a human changed a dependency manifest
  (`package.json`, `go.mod`, `Gemfile`, `requirements*.txt`, …) — new
  dependencies are a supply-chain surface. Bot bumps are exempt.
- File categories `deps`, `infra` (Makefile/Dockerfile/CMake/…), `types`
  (`*.d.ts`, `*.pyi`), and `legal` (LICENSE/NOTICE) alongside
  test/docs/config/code, so manifest/infra/type-only PRs no longer count
  as untested code. Broader test detection: `test_*.py`, `conftest.py`,
  `*_spec.*`, `*Test.java`, `e2e/`, `testdata/`, `__mocks__/`.

### Fixed

- `no-verification` no longer fires when test files were touched or the
  PR is docs-only/CI-only (11/29 → 4/29 on merged real PRs). A bare
  "screenshot" claim doesn't count; actual image markup does.
- `no-linked-issue` now searches the title too (Django `Refs #33718 -- …`),
  plus `refs`/`backport-of` trailers and external tracker links
  (7/29 → 3/29). Skipped for docs-only/CI-only PRs.
- `empty-description` downgrades to info when the title is specific and
  an issue is linked (refs-only body), instead of stacking two warns
  into "high" attention for a 9-line fix.
- Dependabot `go.mod`/`go.sum` bumps no longer trigger
  `code-without-tests`; `*.lock`/`*.pb.go`/`*_generated.*` count as
  generated, while `*.min.js` deliberately counts as code.
- `vague-title` judges CJK titles by character meaning, not Latin length.
- Robustness: malformed library input no longer crashes; titles and
  filenames are sanitized before Markdown rendering (no heading
  injection); unclosed HTML template comments are stripped.

## [0.1.0] - 2026-12-31

First publishable MVP.

### Added

- Deterministic signal engine (`analyzePr`) and Markdown card renderer
  (`renderCard`), zero runtime dependencies, Node ≥ 20.
- Signals: `huge-diff`, `large-diff`, `code-without-tests`,
  `empty-description` (untouched PR templates count as empty),
  `no-verification`, `no-linked-issue`, `docs-only-fix`, `vague-title`,
  `tests-only`, `ci-workflow-changed`, `binary-files` (info for media,
  warn for executables/archives), `generated-heavy`, `heavy-deletions`,
  and `files-truncated` (GitHub 3,000-file API cap detection).
- Generated/lock/snapshot files are excluded from size signals; bot PRs
  skip title/description signals.
- Configuration via `.oss-signal-gate.json`: `thresholds` (large/huge),
  `ignorePaths` globs, `disableSignals`, `requireTests`,
  `minTitleLength`, `minBodyLength`. Strict validation — unknown keys or
  signal IDs are errors, not silently ignored.
- CLI: Markdown/JSON output, stdin input, `--config` / `--no-config`
  (auto-loads `./.oss-signal-gate.json`), `--fail-on alert|warn|never`,
  `--help`, `--version`. Exit codes: 0 ok, 1 gate tripped, 2 bad
  usage/input/config.
- GitHub Action (composite, read-only, fork-safe): card written to the job
  summary, `fail-on` and `config` inputs, config loaded from the PR base
  branch, correct pagination for PRs over 100 files
  (`gh api --paginate --slurp`).
- Examples (`examples/`), CI on Node 20/22, contributing guide.
