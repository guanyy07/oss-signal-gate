# OSS Signal Gate

[![CI](https://github.com/guanyy07/oss-signal-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/guanyy07/oss-signal-gate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

<p align="center"><img src="docs/assets/hero.png" alt="OSS Signal Gate" width="100%"></p>

<p align="center"><a href="https://guanyy07.github.io/oss-signal-gate/"><b>Website</b></a> · <a href="docs/assets/demo.gif">Demo GIF</a> · <a href="https://www.npmjs.com/package/oss-signal-gate">npm</a></p>

<p align="center"><img src="docs/assets/demo.gif" alt="OSS Signal Gate demo" width="100%"></p>
**Explainable PR signals for maintainers drowning in low-effort PRs.**

AI made opening a PR nearly free; reviewing one is not. Signal Gate does
**not** guess "was this written by AI?" with a black-box model. It computes
deterministic, explainable signals from the PR's title, description, and file
list, and renders a maintainer-attention card into the job summary:

- 🚨 Very large diff (generated/lock/snapshot files excluded first)
- ⚠️ Code changed but no tests touched — or the tests covering it were deleted/gutted to make the check pass
- ⚠️ Empty or near-empty PR description (untouched templates count as empty)
- ⚠️ CI/workflow files changed
- 🚨 Forbidden paths touched, ⚠️ sensitive paths, ℹ️ CODEOWNERS owner review needed (opt-in repo constraints)
- ℹ️ First PR from this author here / large diff with no merged-PR history (opt-in contributor history — context only, never a mark against newcomers)
- ℹ️ Vague title, tests-only change, binary files, heavy deletions, and more

No single magic score, **never auto-closes, never comments, never
labels** (hard design rules, not settings — config keys or flags asking
for them are errors), no LLM judging whether PR claims are true, and no
hard CI gate by default. The only output surfaces are the job summary
and JSON: one card per run, no comment spam. Every signal shows its evidence (the measured value vs. the
threshold, the offending filenames) so a maintainer can agree or dismiss it
in seconds. Signals are prompts for a human look, not a verdict — that is
how you avoid false-positive drama with first-time contributors.

Zero runtime dependencies. TypeScript, Node ≥ 20.

## Quick start (GitHub Action)

Add `.github/workflows/signal-gate.yml` to your repository:

```yaml
name: Signal Gate
on: pull_request
permissions:
  contents: read
  pull-requests: read
jobs:
  signal:
    runs-on: ubuntu-latest
    steps:
      - uses: guanyy07/oss-signal-gate@v1
        with:
          fail-on: never   # alert | warn | never — start with never
```

No checkout step is needed. The card lands in the job summary. The action
only reads PR metadata through the API; it never uses `pull_request_target`
and never executes PR code, so fork PRs are safe with read-only permissions.

**Rollout advice:** run with `fail-on: never` for a week or two and read the
cards. Tune thresholds / disable noisy signals (see Configuration), and only
then consider `fail-on: alert` or `warn`. False-positive annoyance on healthy
PRs is the #1 reason maintainers drop triage tools.

### Action inputs

| Input | Default | Description |
|---|---|---|
| `fail-on` | `never` | Fail the job when a signal at or above this severity fires: `alert`, `warn`, or `never`. The card is always written to the step summary first. |
| `output` | `summary` | `summary` = Markdown card in the job summary; `json` = the same analysis as JSON in the summary; `annotations` = `::error`/`::warning`/`::notice` workflow commands in the Actions log (alert/warn/info, at most 10 per severity, the rest counted in a summary `::notice`). There is deliberately no comment/label/close mode. |
| `config` | *(auto)* | Rules file path in your repo, loaded from the PR's **base branch** so a PR cannot weaken its own gate. Default auto-discovers `.signal-gate.yml`, then `.oss-signal-gate.json`. `none` disables config loading. Missing file on the base branch → defaults. |
| `contributor-history` | `false` | Fetch the author's PR history in this repo (prior PRs, prior merged PRs, account age) via the Search API for the opt-in contributor-history signals. Costs extra Search API calls, so it is off by default; it only takes effect when the base-branch config also sets `contributor_history.enabled: true`. |

## Quick start (CLI)

On npm (Node >= 20):

```bash
npx oss-signal-gate pr.json                  # Markdown card
npx oss-signal-gate pr.json --format json    # machine-readable analysis
npx oss-signal-gate pr.json --format github  # GitHub Actions annotations (::error/::warning/::notice)
cat pr.json | npx oss-signal-gate - --fail-on alert
npx oss-signal-gate pr.json --config .oss-signal-gate.json
npx oss-signal-gate batch pr1.json pr2.json pr3.json   # rank a queue of PRs
npx oss-signal-gate --help
```

Input mirrors the GitHub API — extra fields are ignored, `body` may be `null`:

```json
{
  "title": "fix: parser edge case in empty input",
  "body": "Fixes #12. Verified with npm test.",
  "files": [
    { "filename": "src/parse.ts", "additions": 10, "deletions": 2 },
    { "filename": "test/parse.test.ts", "additions": 20, "deletions": 0 }
  ]
}
```

You can produce this shape for any real PR with the `gh` CLI:

```bash
gh api repos/OWNER/REPO/pulls/123 > pr.json
gh api repos/OWNER/REPO/pulls/123/files --paginate --slurp > pages.json
node -e "const fs=require('fs');const pr=JSON.parse(fs.readFileSync('pr.json'));pr.files=JSON.parse(fs.readFileSync('pages.json')).flat();fs.writeFileSync('input.json',JSON.stringify(pr))"
npx oss-signal-gate input.json
```

Exit codes: `0` ok · `1` `--fail-on` severity reached (card still printed) ·
`2` bad usage, unreadable/invalid input, or invalid config.

Try the bundled examples (see [`examples/`](examples/README.md)). From a
clone, one command reproduces every card in this README verbatim
(no network, no token; CI runs it too, so the docs cannot drift from the code):

```bash
npm run demo
```

## Example card

For [`examples/low-effort-large-pr.json`](examples/low-effort-large-pr.json)
(a vague 25-file PR with no description, no tests, a workflow change, and a
binary asset):

Real output of `npm run demo` (the last of its three examples):

```console
$ node dist/src/cli.js examples/low-effort-large-pr.json --no-config
<!-- oss-signal-gate -->
## 🛡️ OSS Signal Gate

**Maintainer attention: high** · 25 counted file(s) (+796/-1274), generated/lock/ignored files excluded.

- 🚨 **Very large diff** — 25 counted files, +796/-1274 lines (threshold: >50 files or >2000 lines; generated/lock/ignored files excluded). Consider asking for a split.
- ⚠️ **Code changed, no tests touched** — 24 code file(s) changed and no test file was added or updated.
- ⚠️ **CI/workflow files changed** — 1 CI file(s) changed: `.github/workflows/ci.yml`. Workflow changes can alter what runs on every PR — worth a deliberate look.
- ℹ️ **Binary files changed** — 1 binary file(s): `assets/logo.png`. Binaries cannot be reviewed line-by-line (screenshots/fixtures are often fine).
- ℹ️ **Vague or very short title** — Title "update stuff" does not say what changed. A specific title helps triage and changelogs.
- ⚠️ **Missing PR description** — Description is 0 character(s) after stripping template boilerplate (minimum 20); reviewers cannot tell what or why.

_Deterministic signals only: no AI-detection guessing, never auto-closes, never comments or labels. Signals are prompts for a human look, not a verdict._
[exit 0]
```

A clean PR produces `✅ No signals. Nothing here needs special attention.`

"Maintainer attention" (`low` / `medium` / `high`) is a triage hint derived
from signal severities (any alert, or ≥2 warnings → `high`; one warning →
`medium`). It is deliberately coarse — there is no 0–100 score to game or
argue about.

`--format github` prints the same signals as GitHub Actions
workflow-command annotations instead of a card — alert → `::error`,
warn → `::warning`, info → `::notice`, at most 10 per severity (the
runner's per-step display limit; overflow is counted in one summary
`::notice`, never silently dropped), and a clean PR emits one
`::notice`. The Action exposes this as `output: annotations`. Exit
codes and `--fail-on` are identical in every format; annotation level
reflects the signal's own severity, never `--fail-on`.

## Batch triage (rank a queue of PRs)

A maintainer rarely faces one PR; they face a queue. `batch` runs the
exact same per-PR analysis (same config, same signals, same attention)
over several PR JSON files and prints one ranked summary, so you know
where to look first:

```bash
npx oss-signal-gate batch pr1.json pr2.json pr3.json
npx oss-signal-gate batch pr1.json pr2.json --format json --fail-on warn
cat prs.ndjson | npx oss-signal-gate batch -   # NDJSON: one PR object per line
```

Real output of `npm run demo` (its batch case, over the bundled examples
passed in clean/docs/low-effort order — the ranking, not the input order,
decides):

```console
$ node dist/src/cli.js batch examples/clean-pr.json examples/docs-pr.json examples/low-effort-large-pr.json --no-config
<!-- oss-signal-gate -->
## 🛡️ OSS Signal Gate — batch triage

3 PR(s) analyzed · attention: 1 high, 0 medium, 2 low. Ranked by attention, then highest severity, alert/warn counts, counted diff size, then input order.

| # | PR | Title | Attention (top severity) | Key signals | Counted | Suggested next step |
|---|---|---|---|---|---|---|
| 1 | examples/low-effort-large-pr.json | update stuff | high (alert) | 🚨×1 ⚠️×3 ℹ️×2 — `huge-diff`, `code-without-tests`, `ci-workflow-changed` (+3 more) | 25 file(s) (+796/-1274) | Consider asking for a split before deep review |
| 2 | examples/docs-pr.json | Fix typo in README installation section | low (info) | 🚨×0 ⚠️×0 ℹ️×1 — `docs-only-fix` | 1 file(s) (+1/-1) | Quick look when convenient (info only) |
| 3 | examples/clean-pr.json | Fix off-by-one in pagination cursor when page size is 1 | low (none) | ✅ none | 2 file(s) (+34/-4) | Likely a quick review (no signals) |

_Deterministic signals only: no AI-detection guessing, never auto-closes, never comments or labels. Ranking is a triage order, not a verdict._
[exit 0]
```

**Ranking is deterministic and explainable — there is no composite
score.** In order: (1) maintainer attention `high > medium > low`;
(2) highest signal severity `alert > warn > info > none`; (3) number of
alert signals, then number of warn signals; (4) counted diff size
(additions + deletions), then counted files; (5) input order. Info
signals deliberately never count in step 3, so contributor-history
context (`first-pr`) cannot move a newcomer's PR up the queue. The
"suggested next step" is a fixed mapping from the signals (forbidden
paths → check policy first; `huge-diff` → consider asking for a split;
any alert → review first; …), not a verdict.

Semantics, exactly:

| Question | Answer |
|---|---|
| Inputs | One or more PR JSON files, and/or `-` for NDJSON on stdin (one PR object per line, blank lines skipped; `-` at most once, may be mixed with files). A PR JSON carrying GitHub's `number` field is labelled `#123` alongside its source. Titles are escaped (`\|`, `\[`, newlines collapsed) so a title cannot break the table or smuggle a link. |
| `--format github` | One annotation per signal (`::error` alert, `::warning` warn, `::notice` info), titles carrying the PR label and signal id; the 10-per-severity cap is shared across the queue, overflow is counted in a trailing summary `::notice`, and input errors become `::error`. Untrusted text (titles, ids, paths in details) is workflow-command-escaped, so a PR cannot forge annotations. |
| `--format json` | `{ total, analyzed, errors, byAttention, results }`; each result has `rank`, `id`, `number`, `title`, `attention`, `highestSeverity`, `signalCounts`, `keySignals` (top 3, highest severity first), `suggestedAction`, the full single-PR `analysis` (`signals`/`attention`/`stats`, identical to single mode), and `error`. |
| `--fail-on` | Same meaning as single mode, over the whole queue: exit `1` when **any** PR has a signal at/above the severity; the summary is printed either way. |
| Bad inputs | An unreadable/invalid file or NDJSON line does not abort the queue and is never silently dropped: it becomes an unranked error row (source + reason listed under the table; `rank: null`, `error: "…"` in JSON) and the rest still rank. Exit code is then `2` — taking precedence over `--fail-on`'s `1`, because part of the queue was not analyzed — with the summary still printed. |
| Empty input | `batch` with no files, or stdin with no PR lines, is an error (exit `2`, no table), not an empty success. |
| Config & opt-ins | Identical to single mode: `--config`, auto-discovery of `./.signal-gate.yml` / `./.oss-signal-gate.json`, and `--no-config` share the same loading path, and an invalid config is fatal (exit `2`, no summary) rather than ranking under unintended rules. `--gitattributes` / `--codeowners` describe the base branch, so in batch they apply to every PR; `contributorHistory` and `repoConstraints` behave per-PR exactly as in single mode (history data comes from each PR's own JSON). |

## Signals

| ID | Severity | Trigger |
|---|---|---|
| `huge-diff` | 🚨 alert | Counted files/lines exceed the `huge` threshold (default >50 files or >2000 lines). Suppresses `large-diff`. |
| `large-diff` | ⚠️ warn | Counted files/lines exceed the `large` threshold (default >20 files or >800 lines). |
| `code-without-tests` | ⚠️ warn | ≥1 surviving code file changed (pure deletions don't count), no test file touched. Docs/legal/deps/infra/type-declaration/config files don't count as code. Skipped when `requireTests: false`. |
| `empty-description` | ⚠️ warn / ℹ️ info | Body shorter than `minBodyLength` (default 20) after stripping HTML comments, headings, and empty checkboxes. Downgraded to info when the title is specific and an issue is linked (a refs-only body is thin, not empty), for first-time contributors, and on docs-only PRs (the diff and title carry the context). |
| `ci-workflow-changed` | ⚠️ warn | `.github/workflows/**`, `.github/actions/**`, `.gitlab-ci.yml`, `.circleci/**`, `azure-pipelines.yml`, `Jenkinsfile`, or `.travis.yml` changed — including a workflow renamed *out* of its CI path (`ci.yml` → `ci.yml.disabled` disables it like deleting it; renames are judged on both paths via `previous_filename`). |
| `files-truncated` | ⚠️ warn | PR's `changed_files` exceeds the listed files (GitHub caps the files API at 3,000), so size signals are a lower bound. |
| `binary-files` | ℹ️ info / ⚠️ warn | Binary-extension files changed, including a binary renamed to a non-binary extension (`helper.exe` → `helper.dat` is still binary content). Info for media/docs assets and executables under test/fixture paths; warn for shipped executables/archives (`.exe`, `.dll`, `.so`, `.zip`, `.wasm`, …), judged on either end of a rename. |
| `vague-title` | ℹ️ info | Title is only generic words ("update stuff") or shorter than `minTitleLength` (default 10) after stripping a conventional-commit prefix. `Fix #123` and version bumps are exempt. |
| `tests-only` | ℹ️ info | Every counted file is a test/fixture. Usually a quick review (not fired when the tests are being deleted — see `tests-removed`). |
| `tests-removed` | ⚠️ warn / ℹ️ info | Test files deleted, gutted/shrunk (additions at most a quarter of deletions per file), or renamed out of the test path with deletions reported (the rename spelling of a deletion; additions in the non-test destination do not offset the loss, and a pure rename reports no deletions to threshold) with a net test-line loss ≥ `thresholds.testsRemoved.minLines` (default 50) after offsetting added test lines — the threshold is on the aggregate loss, so gutting spread across many files counts just like deleting many small files, while moving/replacing tests stays quiet; fixture/testdata churn excluded. Warn when surviving code changed in the same PR (the make-CI-green-by-deleting-tests shape; subsumes `code-without-tests` instead of double-warning); info when no live code changed (feature removal taking its tests) and for first-time contributors. Deleted tests never satisfy `code-without-tests` or count as verification. |
| `generated-heavy` | ℹ️ info | ≥80% of changed lines (and ≥500 lines) are generated/lock/snapshot churn, excluded from size signals. |
| `heavy-deletions` | ℹ️ info | ≥200 counted deletions and deletions ≥ 4× additions. Often healthy dead-code removal — confirming intent. |
| `no-verification` | ℹ️ info | Description never mentions testing/verification/repro (incl. 测试/验证） **and** no test file was touched. A bare "screenshot" claim doesn't count — actual image markup does. Skipped for docs-only/CI-only PRs. |
| `no-linked-issue` | ℹ️ info | No `#123`, issue URL, fixes/closes/resolves/refs reference, or external-tracker link in the **title or** description (Django-style `Refs #33718 -- …` counts). Skipped for docs-only/CI-only PRs. |
| `docs-only-fix` | ℹ️ info | Only documentation changed but the title says "fix". Often legitimate. |
| `forbidden-paths` | 🚨 alert | A file matches `repoConstraints.forbiddenPaths` (opt-in), on either end of a rename. Names the pattern and files. |
| `sensitive-paths` | ⚠️ warn | A file matches `repoConstraints.sensitivePaths` (opt-in), on either end of a rename: designated reviewers should look. Does not claim review happened. |
| `codeowners-review` | ℹ️ info / ⚠️ warn | `repoConstraints.codeowners: true` and touched files have owners per the base-branch CODEOWNERS (info, owners listed; a rename lists both the old and new path's owners); warn when the file is missing or invalid, so the check visibly did not run. Never claims review happened. |
| `first-pr` | ℹ️ info | Opt-in contributor history shows this is the author's first PR in this repository. Context for a welcoming review — being new is not a negative signal, and it never raises attention. |
| `first-pr-large-diff` | ℹ️ info | Opt-in contributor history shows no merged PRs here before this one, and the diff is already over the large-diff bar. Info only: the size signal carries the severity and applies to everyone equally; history changes the suggested response (guide / help split), not the bar. |
| `contributor-history-unavailable` | ⚠️ warn | `contributorHistory.enabled: true` but no history data was supplied/fetched, so the history check visibly did not run. Never a silent pass. |
| `deps-changed` | ℹ️ info | Dependency manifest changed (`package.json`, `go.mod`, `Gemfile`, `requirements*.txt`, …) by a human, including a pure rename into or out of a manifest path. New dependencies are a supply-chain surface; routine bot bumps are exempt. |

Notes:

- "Counted" files exclude generated/lock/snapshot files (`package-lock.json`,
  `yarn.lock`, `Cargo.lock`, `go.sum`, `*.snap`, `vendor/`, `generated/`, …)
  and paths your repo marks `linguist-generated` in `.gitattributes` (the
  Action reads it from the PR **base** branch, so a PR cannot mark its own
  code generated; `-linguist-generated` overrides the built-in heuristic,
  and CI/binary signals still see every file),
  pure renames (`status: "renamed"` with zero line changes — a 60-file
  directory move is not a huge diff; renames with edits still count),
  and anything matching your `ignorePaths`. Path-identity signals
  (`ci-workflow-changed`, `deps-changed`, `binary-files`, repo
  constraints, CODEOWNERS) judge both ends of a rename via
  `previous_filename`: renaming a workflow out of
  `.github/workflows/` disables it like deleting it, renaming
  `helper.exe` to `helper.dat` does not make it reviewable, and moving
  a file out of a forbidden/sensitive/owned path does not escape the
  check. Volume signals judge the new path only, with one exception:
  an edited rename reports its deletions, so `tests-removed` applies
  its line threshold to a test file renamed out of the test path,
  exactly as deleting it would. A pure rename reports no line count,
  so no line threshold can apply to it.
- When nothing is counted (lockfile/generated/pure-rename-only PR), the
  description/verification/issue signals stay silent: there is no
  reviewable change to describe.
- CJK description characters count double toward `minBodyLength`, for the
  same reason CJK titles are not judged by latin length: a complete
  Chinese description is concise, not empty.
- Bot PRs (GitHub `type: "Bot"` or a `[bot]` login, e.g. Dependabot) skip the
  title/description signals but still get size/CI/binary signals.
- **Newcomer-friendly by default** (`newcomerFriendly: true`): when the
  PR's `author_association` is `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`,
  or `NONE`, process nags soften — `code-without-tests`,
  `tests-removed`, and `empty-description` drop from warn to info, and the info nags
  (`vague-title`, `no-verification`, `no-linked-issue`) are suppressed.
  Risk signals (size, CI, binary, deps, repo constraints) never soften. A first PR should
  get a pointer to the test setup, not a wall of warnings; set
  `newcomer_friendly: false` to judge everyone identically.
- **Contributor history is context, never a mark against newcomers**
  (opt-in `contributorHistory`): a first PR is info, a large diff with no
  merged-PR track record here is info, and neither raises severity or
  attention — size/risk signals judge everyone identically. See
  [Contributor-history signals](#contributor-history-signals-opt-in).
- **Per-path thresholds for monorepos** (opt-in `pathThresholds`): counted
  files are bucketed by the most specific matching glob rule — lenient for
  `docs/**`, strict for `packages/core/**` — and the size, heavy-deletion,
  and code-without-tests signals judge each bucket against its own
  thresholds. See [Per-path thresholds](#per-path-thresholds-monorepos).
- `no-verification` is a deterministic *presence* check (is there a note /
  test file?), never a judgement — LLM or otherwise — of whether a PR's
  claims are true.
- Every signal can be turned off individually via `disableSignals`.

## Configuration

Rules live in your repo, external to the action. Create
`.signal-gate.yml` in the repo root (all fields optional; snake_case in
YAML, camelCase also accepted — see
[`examples/signal-gate.yml`](examples/signal-gate.yml)):

```yaml
thresholds:
  large: { files: 20, lines: 800 }
  huge: { files: 50, lines: 2000 }
  generated_heavy: { min_lines: 500, min_share: 0.8 }
  heavy_deletions: { min_deletions: 200, ratio: 4 }
  tests_removed: { min_lines: 50 }
ignore_paths: ["dist/**", "build/**", "**/*.snap"]
repo_constraints:
  forbidden_paths: ["vendor/**", "*.pem"]
  sensitive_paths: ["src/auth/**"]
  codeowners: true
contributor_history:
  enabled: true   # first-PR context (info only); Action also needs the
                  # contributor-history input to fetch the data
disable_signals: [no-linked-issue]
require_tests: true
newcomer_friendly: true
min_title_length: 10
min_body_length: 20
```

The JSON form (`.oss-signal-gate.json`, camelCase keys: `ignorePaths`,
`disableSignals`, `requireTests`, `newcomerFriendly`, `minTitleLength`,
`minBodyLength`, `repoConstraints.forbiddenPaths`, …) keeps working; if both
exist, `.signal-gate.yml` wins. The YAML parser is a deliberately small
subset (maps, scalar lists, lists of mappings, flow collections, comments
— zero dependencies); anchors/block scalars/tabs are line-numbered
errors, use JSON if you need full YAML.

| Key | Type | Default | Description |
|---|---|---|---|
| `thresholds.large.files` / `.lines` | positive int | `20` / `800` | `large-diff` fires above either value. |
| `thresholds.huge.files` / `.lines` | positive int | `50` / `2000` | `huge-diff` fires above either value. Must exceed the `large` values. |
| `thresholds.generatedHeavy.minLines` / `.minShare` | positive int / number (0,1] | `500` / `0.8` | `generated-heavy` fires at/above both: generated/lock lines and their share of all changed lines. |
| `thresholds.heavyDeletions.minDeletions` / `.ratio` | positive int / number [1,1000] | `200` / `4` | `heavy-deletions` fires at/above both: counted deletions and the deletions/additions ratio. |
| `thresholds.testsRemoved.minLines` | positive int | `50` | `tests-removed` fires when net test-line loss (deleted/gutted test deletions minus surviving test additions) reaches this. |
| `ignorePaths` | string[] | `[]` | Globs excluded from counted stats **and** every file-based signal (so ignoring `.github/**` also silences `ci-workflow-changed` — deliberately, and safe because the Action reads config from the base branch). Same dialect and strict validation as the other glob lists: `./dist/**`, `dist\**`, and `dist/` normalize to `dist/**`; `/dist/**`, `!…`, `[...]`, `{a,b}`, `***`, `//`, and `..` are config errors, never silently-dead rules. |
| `disableSignals` | string[] | `[]` | Signal IDs to never emit. Unknown IDs are a config error. |
| `requireTests` | boolean | `true` | `false` disables `code-without-tests` (equivalent to listing it in `disableSignals`). |
| `minTitleLength` | int 0–200 | `10` | Minimum specific-title length for `vague-title`. |
| `minBodyLength` | int 0–10000 | `20` | Minimum description length for `empty-description`. |
| `newcomerFriendly` | boolean | `true` | Soften process nags for first-time contributors (above). Risk signals unchanged. |
| `pathThresholds` | rule[] | `[]` | Per-path threshold rules for monorepos (below). Empty/absent = exactly the global behaviour. |
| `repoConstraints` | object | off | Forbidden/sensitive path globs and CODEOWNERS checking (below). Empty/absent = exactly the global behaviour. |
| `contributorHistory` | object | off | First-PR / prior-merged context signals (below). `enabled: false`/absent = exactly the global behaviour. |

Partial configs merge over the defaults field-by-field. Validation is
strict: unknown keys, unknown signal IDs, non-integer or inverted thresholds
are errors (CLI exit 2), never silently ignored — a typo like
`disabelSignals` must not leave a noisy signal running. Keys asking for
`autoClose` / `autoLabel` / `comment` / `llm` / `aiDetection` are errors
too, with the reason spelled out: **signal-gate never auto-closes,
comments, labels, or uses an LLM to judge PR claims — that is a hard
design rule, not a setting you can flip.**

**Glob dialect:** `**` matches any characters including `/` (`**/` also
matches zero directories), `*` matches any characters except `/`, `?` matches
one character except `/`. A pattern with no `/` matches the basename at any
depth (`*.snap`). Matching is case-sensitive, paths use `/`, and dotfiles
match (`.github/**` works). Every config glob list (`ignorePaths`,
per-path rules, repo constraints) shares this dialect and its strict
validation/normalization, so a pattern the dialect cannot express is a
config error everywhere, not a silently-dead rule in one list.

### Per-path thresholds (monorepos)

Different directories deserve different bars: docs churn is cheap, core
changes are not. `path_thresholds` (YAML) / `pathThresholds` (JSON) is a
list of glob rules; each counted file joins the bucket of its most
specific matching rule, or the default bucket judged by the global config:

```yaml
path_thresholds:
  - pattern: "docs/**"            # lenient: big docs PRs are fine
    require_tests: false
    thresholds:
      large: { files: 100, lines: 5000 }
      huge: { files: 200, lines: 10000 }
      heavy_deletions: { min_deletions: 5000, ratio: 4 }
  - pattern: "packages/core/**"   # strict: small core diffs already warn
    require_tests: true
    thresholds:
      large: { files: 5, lines: 200 }
      huge: { files: 10, lines: 500 }
```

Semantics, exactly:

| Question | Answer |
|---|---|
| Which signals are per-path? | `large-diff` / `huge-diff`, `heavy-deletions`, and `code-without-tests` (via each rule's `require_tests`). A rule may override any subset of `thresholds.large` / `.huge` / `.heavy_deletions` (same fields and validation as the globals) and/or `require_tests`; unset fields inherit the global config. |
| How is size judged? | Per bucket, not on the PR total: any bucket over its `huge` threshold alerts, else any over its `large` warns, and the signal names each offending bucket with its counts and threshold. A PR spread across buckets, each under its own limit, does not fire a size signal even if the total would. |
| Which rule wins when several match? | The most specific: longest literal prefix (before the first wildcard), then most literal characters, then fewest wildcards; exact ties go to the rule declared first. So `packages/core/**` beats `packages/**` regardless of order. |
| Where must tests live? | Anywhere in the PR. `require_tests` decides which buckets' surviving code demands a touched test file (in either direction vs the global setting); any counted test file satisfies every bucket, since monorepo tests often live outside the package they cover. File category still decides what is code: a `.md` in a strict bucket demands no tests, code under a lenient bucket is exempt. |
| What is *not* per-path? | Generated handling (built-in heuristic + `.gitattributes` `linguist-generated`) and `ignorePaths` run first: ignored/generated/pure-rename files never enter a bucket, so there is no per-path `generatedHeavy`. CI, binary, and dependency-manifest signals are unchanged and still see every visible file. Deleted files count toward their bucket (deletions); renames with edits count under the new path. |
| Pattern rules | Repo-relative globs in the dialect above; `docs/` is shorthand for `docs/**`, a leading `./` is stripped, and `\` becomes `/`. Absolute paths, `..` segments, `!` negation, `[...]` classes, `{a,b}` braces, `***`, duplicate patterns, unknown fields, and rules with no override at all are config errors (exit 2), never silently ignored. File paths are normalized for matching (`./` stripped, `\` → `/`, repeated `/` collapsed); matching stays case-sensitive and `..` in a file path is not resolved. |
| How do I see what applied? | The card lists the buckets that received counted files; JSON output adds `stats.pathRules` — one entry per rule plus the default bucket (`pattern: null`), with counted files, `+`/`-` lines, and the effective thresholds/`requireTests` each bucket was judged against, including zero-count (unused) rules. Signal details name the bucket that fired. |

With no `path_thresholds` configured, output is byte-identical to the
global-threshold behaviour — the feature is strictly opt-in.

### Repo constraints (forbidden paths, sensitive paths, CODEOWNERS)

Declare paths a PR must not touch, paths that need designated
reviewers, and optionally have the card name the CODEOWNERS owners
for touched paths:

```yaml
repo_constraints:
  forbidden_paths: ["vendor/**", "*.pem"]   # 🚨 alert on any hit
  sensitive_paths: ["src/auth/**"]          # ⚠️ warn on any hit
  codeowners: true                          # ℹ️ owners per CODEOWNERS
```

Semantics, exactly:

| Question | Answer |
|---|---|
| Which files are checked? | Every visible file, not just counted ones: generated/lock files, pure renames (judged on both the old and new path, so renaming *out of* a forbidden path counts just like renaming into one), and deletions all count, because the constraint is about the path, not review volume. `ignorePaths` still removes a file from every signal, constraints included — so do not ignore a path you also forbid. |
| Pattern dialect | The config glob dialect above, with the same strict validation as per-path rules (repo-relative, no `!`/`[...]`/`{a,b}`/`***`/`..`, duplicates within one list are errors; the same pattern in both lists is deliberate overlap). `vendor/` is shorthand for `vendor/**` and is anchored at the root — use `**/vendor/**` for any depth; a slash-free pattern like `*.pem` matches the basename at any depth. A file matching several patterns in one list is reported under the first; a file can be forbidden, sensitive, and owned at once, and each signal fires. |
| Severities / newcomers / bots | `forbidden-paths` alert, `sensitive-paths` warn, `codeowners-review` info. These are risk/policy signals: newcomer-friendly softening never applies and bot PRs are not exempt. Each can be turned off via `disableSignals`. |
| Where does CODEOWNERS come from? | The PR **base branch**, never the head, in GitHub's own search order: `.github/CODEOWNERS`, then `CODEOWNERS`, then `docs/CODEOWNERS` (first found wins). The CLI takes `--codeowners <path>`; library input is the `codeowners` text field. Checking is opt-in (`codeowners: true`): with it off, a CODEOWNERS file changes nothing. |
| CODEOWNERS syntax | GitHub flavour, parsed for real: `#` comments (incl. inline), blank lines, `@user` / `@org/team` / email owners, **last matching rule wins** (owners are not merged), and a bare pattern with no owners un-owns its paths. A pattern with no slash matches a name at any depth (`*.js`, `apps/`); a leading/middle slash anchors to the root (`/docs/`, `build/logs/`); a trailing `/` owns everything under the directory recursively; a pattern matching a directory owns its contents (`/apps/github`), except `docs/*`, which GitHub limits to direct files (`docs/*/` is the recursive form). `*`/`?` never cross `/`; `**` as a whole segment matches zero or more directories. |
| What is *not* supported? | As on GitHub: `!` negation (an invalid line), `[...]` character ranges and `\#` escaping (treated literally), paths with spaces, and GitLab `[Section]` headers (parsed as a literal pattern matching no normal path). Any invalid line (bad owner token or `!`) makes the whole file invalid — GitHub does not detect such a file at all — and the card warns with the line numbers instead of guessing owners. Enabled but no CODEOWNERS found on the base branch also warns: the check visibly did not run, it is not a pass. An empty/comment-only file is valid and owns nothing. |
| What is *not* claimed? | The signal names who *should* review; it does not check whether owner review has happened, or whether the listed owners exist or have write access (GitHub silently assigns nobody for owners without access). Pair it with branch protection / required code-owner reviews for enforcement. |
| How do I see what applied? | JSON output adds `stats.repoConstraints` when any constraint is configured: forbidden/sensitive file counts, plus (when CODEOWNERS checking is on) owned-file count, distinct owners, and missing/invalid state. |

With no `repo_constraints` configured, output is byte-identical to
before — the feature is strictly opt-in.

### Contributor-history signals (opt-in)

Know whether this is the author's first PR here, and whether a large
diff arrives with no merged-PR track record in this repository:

```yaml
contributor_history:
  enabled: true
```

plus, in the workflow, the Action input that fetches the data (extra
Search API calls, so it is a separate opt-in):

```yaml
      - uses: guanyy07/oss-signal-gate@v1
        with:
          contributor-history: true
```

**The stance, by design: being new is not a negative signal.** Every
project says it wants new contributors; a triage tool that flags
"first PR" as a warning works against that and teaches maintainers to
read newcomers as suspects. So history here only adds *context* and
one *combination* signal, both info-level: they never raise severity
or maintainer attention on their own, and size/risk signals judge
everyone identically. What history changes is the suggested response
— welcome and point at the contributing guide; offer to help split a
large first diff instead of just requesting changes — not the bar the
change has to clear. There is deliberately no "new account" alarm and
no "trusted contributor" badge (the latter invites rubber-stamping);
account age, when supplied, is stated as a plain fact on the
`first-pr` signal.

Semantics, exactly:

| Question | Answer |
|---|---|
| Which signals? | `first-pr` (info) when history shows no prior PRs by this author here. `first-pr-large-diff` (info) when history shows zero prior merged PRs here *and* the diff is over the large-diff bar (per-path buckets included, exactly where `large-diff`/`huge-diff` would fire). `contributor-history-unavailable` (warn) when enabled but no usable data was supplied. Each can be turned off via `disableSignals`. |
| Where does the data come from? | The Action fetches it when its `contributor-history: true` input is set: prior PRs and prior merged PRs in this repo via the Search API (`created:<PR created_at>` excludes this PR itself, so counts are "before this PR" even on re-runs after merge), plus account age from the user record. Search indexing can lag a few minutes, so a PR opened moments ago may be missing from the counts. CLI/library callers supply a `contributorHistory` object in the PR JSON: `{ "priorPrs": 0, "priorMergedPrs": 0, "firstPr": true, "accountAgeDays": 365 }` — every field optional, supply what you know. |
| What if fields are missing or contradictory? | Counts are authoritative; `firstPr` is only a fallback for callers who know the flag but not the counts, and a merged PR on record disproves a stray `firstPr: true`. Unknown stays unknown: prior PRs with no merged count never guesses a track record, so the combination signal does not fire. Account age alone is not usable history. Malformed counts from library callers are floored/clamped (merged never above prior); the CLI rejects them as bad input (exit 2). |
| Who is exempt? | Bot PRs and insider associations (`OWNER` / `MEMBER` / `COLLABORATOR`): a maintainer's or Dependabot's first PR here is not a newcomer to welcome, and the unavailable warning does not nag them either. `CONTRIBUTOR` is not exempt — a first PR is still factual context. |
| Enabled but no data? | The card warns (`contributor-history-unavailable`) instead of silently passing — the usual cause is enabling the config without the Action's `contributor-history` input, or a failed fetch (fetch failures never fail the job). JSON adds `stats.contributorHistory` whenever history is enabled: normalized counts, derived `firstPr`, account age, or `missing: true`. |
| Interaction with newcomer-friendly? | None. `newcomerFriendly` softening still keys off `author_association` exactly as before; history only adds its own info signals. |

With `contributor_history` absent or `enabled: false`, output is
byte-identical to before — even if history data is present in the
input. The feature is strictly opt-in.

**Where config is read from:** the CLI auto-loads `./.signal-gate.yml`
(else `./.oss-signal-gate.json`) unless `--config` or `--no-config` is
given; `--config` picks YAML vs JSON by extension. The GitHub Action
loads the rules from the PR's **base branch** via the API — never from
the PR head — so contributors cannot disable signals or raise
thresholds for their own PR.

## Library usage

```ts
import { analyzePr, renderCard } from "oss-signal-gate";

const analysis = analyzePr(pr, { thresholds: { large: { files: 10, lines: 400 } } });
console.log(analysis.attention, analysis.signals);
console.log(renderCard(pr, analysis));
```

For a queue, `analyzeBatch(entries, config?)` ranks PRs under one shared
config (see [Batch triage](#batch-triage-rank-a-queue-of-prs) for the
ranking rules) and `renderBatchSummary(batch)` renders the Markdown
table. Entries are `{ id?, pr }`, or `{ id?, error }` for inputs the
caller could not read/parse — those come back as unranked error results
instead of being dropped. An empty entry list throws.

```ts
import { analyzeBatch, renderBatchSummary } from "oss-signal-gate";

const batch = analyzeBatch([{ id: "pr-1.json", pr: pr1 }, { id: "pr-2.json", pr: pr2 }]);
console.log(batch.byAttention, batch.results.map((r) => [r.rank, r.id, r.attention]));
console.log(renderBatchSummary(batch));
```

## Design principles

**Why no AI detection?** "Was this written by an AI?" is the wrong question,
and answering it is a losing game: detectors are unreliable, trivially
evaded, biased against non-native speakers, and put maintainers in the
position of accusing contributors based on a probability. The real cost
driver is review effort, and review effort has deterministic, observable
proxies: diff size, missing tests, missing description, workflow changes.
Those are what Signal Gate measures — each one explainable, each one
dismissible, none of them a claim about who or what wrote the code.

- **Deterministic:** same input → same card, forever. No model, no network,
  no randomness in the analysis path.
- **Explainable:** every signal states its evidence and threshold.
- **No verdict, no spam:** no single score, never auto-closes, never
  comments, never labels — enforced in code (config/flags asking for
  them are errors), not just promised. Default output is one job-summary
  card or JSON. A human decides; the tool just points at where to look.
- **Fork-safe by construction:** read-only API access, `pull_request` only,
  config from the base branch, PR code is never executed.
- **Zero runtime dependencies:** small enough to audit in one sitting.

## FAQ

**Will this block my contributors' PRs?**
Not unless you ask it to. The default `fail-on: never` only writes a card to
the job summary. Even with `fail-on`, nothing is closed or labelled.

**Why is there no PR comment?**
Restraint is the product: one card in the job summary (or JSON), no
comment spam, never auto-close/label. Commenting on fork PRs also
requires write permissions, which usually means `pull_request_target` —
a well-known footgun. The job summary needs no write access at all, and
maintainers actually read it when triaging the check. There is no
comment mode to enable; `--comment` is refused with an explanation.

**My repo legitimately has huge PRs (generated code, vendoring, …).**
Add those paths to `ignorePaths`, raise the thresholds, or disable the size
signals. Generated/lock/snapshot files are already excluded by default.

**A signal is wrong for our project. How do I silence just that one?**
Add its ID to `disable_signals` in `.signal-gate.yml`. If it's wrong for
everyone, please open an issue with the PR shape that triggered it.

**Does it phone home / send my PR data anywhere?**
No. The CLI is fully offline. The Action talks only to the GitHub API for
your own repository, using the workflow's read-only token.

**What about monorepos where tests live elsewhere?**
Test detection covers `test/`, `tests/`, `__tests__/`, `spec/`, `e2e/`,
`testdata/`, fixtures, `*.test.*` / `*.spec.*` / `*_test.*` / `*_spec.*`,
`test_*.py`, `conftest.py`, and `*Test.java`-style names, and any touched
test file satisfies the whole PR. For per-directory bars (lenient docs,
strict core), see [Per-path thresholds](#per-path-thresholds-monorepos).

## Validated on real PRs

Before v1.0.0 the engine was run against 47 real PRs (29 merged +
18 closed-unmerged) from express, Flask, GitHub CLI, Vite, Django, and
Node.js, and the false positives found there drove the v1 fixes:
`no-verification` firing on PRs that touched tests (11/29 merged → 4/29),
issue references living in titles being missed (7/29 → 3/29), Dependabot
`go.mod` bumps flagged as code-without-tests, and `.d.ts`-only PRs
demanding tests. A curated, anonymized subset is kept as a regression
fixture in [`test/fixtures/real-prs.json`](test/fixtures/real-prs.json).

Honest limit, also from that corpus: Flask PRs its maintainers labelled
`[rejected AI]` were well-formed (tests, docs, descriptions) and correctly
produced **low** attention. Signal Gate triages review effort; it does not
and cannot judge whether a change is *right*. A polished-but-wrong PR
passes — that's what human review is for.

Real output for a merged Vite PR whose entire body was `refs #24341 #24308`:

```markdown
**Maintainer attention: medium** · 1 counted file(s) (+7/-2), generated/lock/ignored files excluded.

- ⚠️ **Code changed, no tests touched** — 1 code file(s) changed and no test file was added or updated.
- ℹ️ **Very short PR description** — Description is 18 character(s) after stripping template boilerplate (minimum 20), but the title/body links an issue and the title is specific.
```

## How it differs from other PR tooling

Compared by category, not by cherry-picked products — and including where
Signal Gate is the weaker tool:

| | Size/labeler actions | LLM review/triage bots | GitHub native (CODEOWNERS, templates, required checks) | **Signal Gate** |
|---|---|---|---|---|
| Question answered | "Which paths/size bucket?" | "What does this change mean?" | "Who must approve / what must pass?" | "Where should a human look first?" |
| Basis | Deterministic path/size rules | Model judgement (non-deterministic) | Repo policy | Deterministic, explainable signals with evidence |
| Semantic understanding | None | Yes — catches polished-but-wrong changes Signal Gate passes | None | None (deliberately; see honest limit above) |
| Auto-close / auto-label / comment | Often labels | Often comments | Blocks merge when configured | Never; job-summary card only |
| Cost / data leaving GitHub | Free, in-Actions | Per-PR model cost; diff sent to a provider (unless self-hosted) | Free, native | Free, in-Actions; CLI fully offline |
| Typical false positive | Big-but-mechanical PRs labelled "large" | Confident wrong summaries; style nitpicks | Reviewer bottlenecks from blunt path rules | Mechanical PRs that look like effort (mitigated: generated/rename/deletion exemptions, tunable thresholds) |
| Setup burden | Label config | App install, tokens, prompt/policy tuning | CODEOWNERS upkeep | One workflow file; optional JSON config |

Signal Gate does not replace any of these: pair it with CODEOWNERS for
routing (it can read the base-branch CODEOWNERS and name the owners
on the card, but only GitHub's required reviews enforce them) and,
if you want semantic review, an LLM bot for content. It only
claims the triage layer — and claims no accuracy percentage, because there
is no public labelled benchmark behind such a number (the real-PR corpus
above is the evidence offered instead).

## Performance

The analysis core is not the bottleneck in CI (the GitHub API fetch and
runner startup dominate). Reproduce with `npm run bench` — synthetic PRs,
`analyzePr` only, no CLI startup or API. One run on Node v24:

```console
node v24.22.1 · analyzePr only (no CLI startup, no API)
   10 files · 20000 runs · 0.027 ms/op · 36402 ops/s (sink=0)
  200 files · 2000 runs · 0.249 ms/op · 4008 ops/s (sink=2000)
 3000 files · 200 runs · 3.300 ms/op · 303 ops/s (sink=200)
```

Absolute numbers vary by machine; the shape (roughly linear in file count,
single-digit ms even at GitHub's 3,000-file API cap) is the point.

## Roadmap

- [x] `.gitattributes` `linguist-generated` awareness
- [x] Contributor-history signals (first PR, prior merged PRs)
- [x] False-positive benchmark set from real OSS repos (`test/fixtures/real-prs.json`)
- [x] Repo constraint checks (CODEOWNERS paths, forbidden dirs)
- [x] Per-path thresholds for monorepos
- [x] Batch triage: rank a queue of PRs (`batch` subcommand / `analyzeBatch`)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports with a minimal PR JSON
that reproduces a wrong signal are especially welcome — see `examples/` for
the shape.

## License

MIT
