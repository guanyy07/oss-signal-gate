# Contributing to OSS Signal Gate

Thanks for helping. This project has one job: give maintainers deterministic,
explainable PR signals they can trust. Contributions that keep it small,
auditable, and false-positive-averse are the most valuable.

## Development setup

Requires Node ≥ 20. There are no runtime dependencies; dev dependencies are
just TypeScript and Node types.

```bash
npm ci
npm test        # builds, then runs the node:test suite
npm run build   # tsc -> dist/
```

Try the CLI against the bundled examples:

```bash
node dist/src/cli.js examples/low-effort-large-pr.json --no-config
```

## Ground rules for signals

New or changed signals must be:

1. **Deterministic** — same input, same output. No ML models, no network
   calls, no randomness, no "AI detection" heuristics.
2. **Explainable** — the signal detail must state the evidence: measured
   value vs. threshold, and the offending filenames where relevant.
3. **Conservative** — prefer `info` over `warn`, add floors so tiny PRs
   don't trip ratio-based signals, and think about legitimate cases
   (dead-code removal, docs screenshots, Dependabot, release PRs,
   non-English titles) before picking a severity.
4. **Configurable** — every signal must be disableable via `disableSignals`
   (add its ID to `SIGNAL_IDS`), and thresholds belong in config, not
   hard-coded magic numbers where maintainers would reasonably differ.
5. **Tested** — include tests for the trigger, the non-trigger, and at
   least one boundary/legitimate case. A minimal PR JSON in `examples/`
   is a great regression fixture.

## Reporting false positives

The most helpful bug report is a minimal PR JSON (see `examples/` for the
shape) plus the card it produced and why the signal is wrong. Real-world
shapes beat synthetic ones — anonymize filenames if needed.

## Pull requests

- Keep PRs focused; one signal or fix per PR where possible.
- `npm test` must pass. CI runs Node 20 and 22.
- Update the README signal table and `CHANGELOG.md` (Unreleased section)
  when behavior changes.
- No new runtime dependencies without prior discussion — zero-dependency is
  a feature (auditability + supply-chain safety for a CI tool).

## Security

The Action must stay fork-safe: `pull_request` only, read-only permissions,
never execute PR code, config loaded from the base branch, and never
interpolate PR titles/bodies/filenames into shell commands. If you spot a
way around any of that, please report it privately to the maintainer rather
than opening a public issue.
