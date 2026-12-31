# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
