# Examples

Realistic PR payloads in the GitHub API shape the CLI consumes
(`{ title, body, files: [{ filename, additions, deletions, status }] }`).
Run them from the repo root after `npm run build`:

```bash
npm run demo   # all three cards plus the batch ranking, with exit codes; CI runs this too
node dist/src/cli.js examples/clean-pr.json --no-config
node dist/src/cli.js examples/low-effort-large-pr.json --no-config
node dist/src/cli.js examples/docs-pr.json --no-config
node dist/src/cli.js examples/low-effort-large-pr.json --config examples/signal-gate.yml
node dist/src/cli.js batch examples/clean-pr.json examples/docs-pr.json examples/low-effort-large-pr.json --no-config  # ranked queue; npm run demo runs this too
```

| File | What it shows | Expected result |
|---|---|---|
| `clean-pr.json` | Small focused bug fix: linked issue, verification steps, matching test update | Attention `low`, **no signals** |
| `low-effort-large-pr.json` | Vague title ("update stuff"), empty body, 25 files, no tests, a CI workflow change, a binary asset, heavy deletions | Attention `high`: `huge-diff`, `code-without-tests`, `ci-workflow-changed`, `binary-files`, `vague-title`, `empty-description` |
| `docs-pr.json` | Documentation-only typo fix with a verification note | Attention `low`: `docs-only-fix` (info; docs-only PRs are exempt from `no-linked-issue`) |
| `signal-gate.yml` | Example rules incl. per-path thresholds for monorepos (copy to `.signal-gate.yml` in your repo root and tune) | — |
| `oss-signal-gate.config.json` | Same rules in JSON form (`.oss-signal-gate.json` also works) | — |

These files double as regression fixtures: if you change signal logic, run
all three and check the cards still make sense. When reporting a false
positive, a minimal JSON file like these is the most helpful thing you can
attach.
