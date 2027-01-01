#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import {
  analyzeBatch,
  analyzePr,
  parseSignalGateYaml,
  renderBatchGithubAnnotations,
  renderBatchSummary,
  renderCard,
  renderGithubAnnotations,
  resolveConfig,
  ConfigError,
  YamlError,
  VERSION,
  type BatchEntryInput,
  type PullRequestInput,
} from "./index.js";

const HELP = `oss-signal-gate ${VERSION} — explainable, deterministic PR signals for maintainers.
No AI-detection guessing, never auto-closes/comments/labels, no single
score, no LLM judging PR claims. Output is one card (Markdown or JSON).

Usage:
  oss-signal-gate <pr.json|-> [options]
  cat pr.json | oss-signal-gate - [options]
  oss-signal-gate batch <pr1.json> <pr2.json> [...] [options]
  cat prs.ndjson | oss-signal-gate batch - [options]

Batch mode ranks a queue of PRs for triage (same per-PR analysis and
config as single mode; no composite score). Ranking: attention
(high > medium > low), then highest severity, alert/warn counts,
counted diff size, then input order. "-" reads NDJSON from stdin (one
PR JSON object per line; blank lines skipped) and may be mixed with
files, at most once. A file that is unreadable/invalid becomes an
error row in the summary (the rest still rank) and the exit code is 2,
which takes precedence over --fail-on's 1: the triage is incomplete.
Zero PRs (no files, or empty stdin) is an error, not an empty table.
--gitattributes/--codeowners, when given, apply to every PR in the
batch (they describe the base branch, shared by the whole queue);
contributorHistory stays per-PR, from each PR's own JSON.

Input:
  A JSON file (or "-" for stdin) shaped like the GitHub API:
  { "title": "...", "body": "...", "files": [
      { "filename": "src/a.ts", "additions": 10, "deletions": 2 } ] }
  Extra GitHub fields are ignored. "body" may be null. With
  contributor_history enabled in config, an optional "contributorHistory"
  object ({ "priorPrs": 0, "priorMergedPrs": 0, "firstPr": true,
  "accountAgeDays": 365 }) adds first-PR context; being new is context,
  never a negative signal by itself.

Options:
  --format md|json|github
                         Output format (default: md; "markdown" also works).
                         "github" prints GitHub Actions annotations
                         (::error/::warning/::notice, at most 10 per
                         severity, the rest counted in a summary
                         ::notice) for the Actions log; in batch mode
                         the cap is shared across the queue and input
                         errors become ::error annotations
  --fail-on alert|warn|never
                         Exit 1 when a signal at/above this severity fires
                         (default: never). The card is printed either way.
  --config <path>        Config file: .signal-gate.yml (YAML) or JSON
  --gitattributes <path> .gitattributes from the PR base branch; its
                         linguist-generated paths count as generated
                         (never take this from the PR head)
  --codeowners <path>    CODEOWNERS from the PR base branch; consulted
                         only when repo_constraints.codeowners is true
                         (never take this from the PR head)
  --no-config            Do not auto-load ./.signal-gate.yml / ./.oss-signal-gate.json
  -h, --help             Show this help and exit 0
  --version              Print version and exit 0

Config (rules externalized in your repo):
  Without --config, ./.signal-gate.yml is loaded if present, else
  ./.oss-signal-gate.json. YAML example (.signal-gate.yml):
    thresholds:
      large: { files: 20, lines: 800 }
      huge:  { files: 50, lines: 2000 }
    ignore_paths: ["dist/**", "**/*.snap"]
    path_thresholds:           # per-directory bars (monorepos)
      - pattern: "docs/**"
        require_tests: false
        thresholds: { large: { files: 100, lines: 5000 }, huge: { files: 200, lines: 10000 } }
      - pattern: "packages/core/**"
        thresholds: { large: { files: 5, lines: 200 }, huge: { files: 10, lines: 500 } }
    repo_constraints:          # opt-in path policy (base-branch config)
      forbidden_paths: ["vendor/**", "*.pem"]
      sensitive_paths: ["src/auth/**"]
      codeowners: true         # report CODEOWNERS owners for touched paths
    contributor_history:       # opt-in first-PR context (info only)
      enabled: true            # needs contributorHistory data in the input
    disable_signals: [no-linked-issue]
    require_tests: true
    newcomer_friendly: true
    min_title_length: 10
    min_body_length: 20
  JSON config uses the camelCase spellings (ignorePaths, requireTests,
  newcomerFriendly, ...). Unknown keys / signal ids are errors, not
  silently ignored. Keys asking to auto-close, label, comment, or use an
  LLM are errors too: signal-gate never does those, by design.

Exit codes:
  0  ok (or no signal reached the --fail-on severity)
  1  --fail-on severity reached (in batch: by any PR; summary still printed)
  2  bad usage, unreadable/invalid input, or invalid config
     (in batch: also when any input became an error row, even if
     --fail-on also tripped; the summary is still printed)
`;

function fail(message: string): never {
  console.error(`oss-signal-gate: error: ${message}`);
  console.error("Run with --help for usage.");
  process.exit(2);
}

interface Options {
  batch: boolean;
  inputs: string[];
  format: "md" | "json" | "github";
  failOn: "alert" | "warn" | "never";
  configPath?: string;
  gitattributesPath?: string;
  codeownersPath?: string;
  noConfig: boolean;
}

function parseArgs(args: string[]): Options {
  const opts: Options = { batch: false, inputs: [], format: "md", failOn: "never", noConfig: false };
  // "batch" is a subcommand only as the first argument; a file literally
  // named "batch" can still be analyzed as "./batch".
  if (args[0] === "batch") {
    opts.batch = true;
    args = args.slice(1);
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const takeValue = (flag: string): string => {
      const value = args[++i];
      if (value === undefined) fail(`${flag} requires a value.`);
      return value;
    };
    if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      process.exit(0);
    } else if (arg === "--version") {
      console.log(VERSION);
      process.exit(0);
    } else if (arg === "--format") {
      const v = takeValue("--format");
      if (v === "md" || v === "markdown") opts.format = "md";
      else if (v === "json") opts.format = "json";
      else if (v === "github") opts.format = "github";
      else fail(`--format must be "md", "json" or "github", got "${v}".`);
    } else if (arg === "--fail-on") {
      const v = takeValue("--fail-on");
      if (v === "alert" || v === "warn" || v === "never") opts.failOn = v;
      else fail(`--fail-on must be "alert", "warn" or "never", got "${v}".`);
    } else if (arg === "--config") {
      opts.configPath = takeValue("--config");
    } else if (arg === "--gitattributes") {
      opts.gitattributesPath = takeValue("--gitattributes");
    } else if (arg === "--codeowners") {
      opts.codeownersPath = takeValue("--codeowners");
    } else if (arg === "--no-config") {
      opts.noConfig = true;
    } else if (["--comment", "--sticky-comment", "--auto-close", "--close", "--label", "--auto-label"].includes(arg)) {
      fail(`"${arg}" is not supported: signal-gate never auto-closes, comments, or labels PRs. ` +
        `It writes one card to the job summary (or JSON) and stops.`);
    } else if (arg.startsWith("-") && arg !== "-") {
      fail(`unknown option "${arg}".`);
    } else if (opts.batch) {
      if (arg === "-" && opts.inputs.includes("-"))
        fail('"-" (stdin) may appear at most once in batch mode.');
      opts.inputs.push(arg);
    } else if (opts.inputs.length === 0) {
      opts.inputs.push(arg);
    } else {
      fail(`unexpected extra argument "${arg}" (only one input file; use "batch" to rank several PRs).`);
    }
  }
  return opts;
}

/** Input problem for one PR; fatal in single mode, an error row in batch. */
class InputError extends Error {}

function readInput(path: string): string {
  try {
    return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
  } catch (err) {
    throw new InputError(`cannot read input "${path}": ${(err as Error).message}`);
  }
}

function parsePr(raw: string): PullRequestInput {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new InputError(`input is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new InputError('input must be a JSON object like { "title": ..., "body": ..., "files": [...] }.');
  const pr = data as Record<string, unknown>;
  if (typeof pr.title !== "string") throw new InputError('input "title" must be a string.');
  if (pr.body !== undefined && pr.body !== null && typeof pr.body !== "string")
    throw new InputError('input "body" must be a string or null.');
  if (pr.gitattributes !== undefined && pr.gitattributes !== null &&
      typeof pr.gitattributes !== "string")
    throw new InputError('input "gitattributes" must be a string or null.');
  if (pr.codeowners !== undefined && pr.codeowners !== null &&
      typeof pr.codeowners !== "string")
    throw new InputError('input "codeowners" must be a string or null.');
  if (pr.contributorHistory !== undefined && pr.contributorHistory !== null) {
    const h = pr.contributorHistory;
    if (typeof h !== "object" || Array.isArray(h))
      throw new InputError('input "contributorHistory" must be an object or null.');
    const history = h as Record<string, unknown>;
    for (const key of ["priorPrs", "priorMergedPrs", "accountAgeDays"] as const) {
      const v = history[key];
      if (v !== undefined &&
          (typeof v !== "number" || !Number.isFinite(v) || v < 0 ||
           !Number.isInteger(v)))
        throw new InputError(`input contributorHistory.${key} must be a non-negative integer.`);
    }
    if (history.firstPr !== undefined && typeof history.firstPr !== "boolean")
      throw new InputError('input contributorHistory.firstPr must be true or false.');
  }
  if (!Array.isArray(pr.files)) throw new InputError('input "files" must be an array.');
  for (const [i, f] of pr.files.entries()) {
    if (typeof f !== "object" || f === null) throw new InputError(`input files[${i}] must be an object.`);
    const file = f as Record<string, unknown>;
    if (typeof file.filename !== "string" || file.filename === "")
      throw new InputError(`input files[${i}].filename must be a non-empty string.`);
    if (file.status !== undefined && typeof file.status !== "string")
      throw new InputError(`input files[${i}].status must be a string.`);
    // previous_filename (rename source path) drives the both-ends
    // path checks; a malformed value must not silently drop them.
    if (file.previous_filename !== undefined &&
        (typeof file.previous_filename !== "string" || file.previous_filename === ""))
      throw new InputError(`input files[${i}].previous_filename must be a non-empty string.`);
    for (const key of ["additions", "deletions"] as const) {
      const v = file[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0))
        throw new InputError(`input files[${i}].${key} must be a non-negative number.`);
      if (v === undefined) file[key] = 0;
    }
  }
  return pr as unknown as PullRequestInput;
}

function loadConfig(opts: Options): unknown {
  let path = opts.configPath;
  if (!path && !opts.noConfig) {
    // .signal-gate.yml is the primary external-rules file; the JSON name
    // keeps working for existing adopters.
    for (const candidate of [".signal-gate.yml", ".signal-gate.yaml", ".oss-signal-gate.json"])
      if (existsSync(candidate)) { path = candidate; break; }
  }
  if (!path) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read config "${path}": ${(err as Error).message}`);
  }
  try {
    if (/\.ya?ml$/i.test(path)) return parseSignalGateYaml(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      fail(`config "${path}" is not valid JSON: ${(err as Error).message}`);
    }
    return resolveConfig(parsed);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof YamlError)
      fail(`invalid config "${path}": ${err.message}`);
    throw err;
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.inputs.length === 0)
  fail(opts.batch
    ? 'batch mode needs at least one PR file (or "-" for NDJSON on stdin).'
    : 'missing input file (or "-" for stdin).');

// Config loads through the same path in both modes, and a config error
// is fatal (exit 2, no summary) in both: ranking under rules the user
// did not intend would be worse than not ranking at all. Single mode
// keeps its historical order (input first, then config); batch loads
// config first so a bad config fails before a queue is collected.
let config: unknown;
let gitattributes: string | undefined;
let codeowners: string | undefined;

function readShared(path: string | undefined, what: string): string | undefined {
  if (!path) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read ${what} "${path}": ${(err as Error).message}`);
  }
}
function loadShared(): void {
  gitattributes = readShared(opts.gitattributesPath, "gitattributes");
  codeowners = readShared(opts.codeownersPath, "codeowners");
}

function applyShared(pr: PullRequestInput): PullRequestInput {
  if (gitattributes !== undefined) pr.gitattributes = gitattributes;
  if (codeowners !== undefined) pr.codeowners = codeowners;
  return pr;
}

function failOnTripped(severities: Iterable<string>): boolean {
  for (const severity of severities) {
    if (opts.failOn === "alert" && severity === "alert") return true;
    if (opts.failOn === "warn" && (severity === "warn" || severity === "alert"))
      return true;
  }
  return false;
}

if (!opts.batch) {
  let pr: PullRequestInput;
  try {
    pr = parsePr(readInput(opts.inputs[0]));
  } catch (err) {
    if (err instanceof InputError) fail(err.message);
    throw err;
  }
  loadShared();
  applyShared(pr);
  config = loadConfig(opts);
  let analysis;
  try {
    analysis = analyzePr(pr, config);
  } catch (err) {
    if (err instanceof ConfigError) fail(`invalid config: ${err.message}`);
    throw err;
  }
  console.log(
    opts.format === "json"
      ? JSON.stringify(analysis, null, 2)
      : opts.format === "github"
        ? renderGithubAnnotations(pr, analysis)
        : renderCard(pr, analysis),
  );
  process.exit(failOnTripped(analysis.signals.map((s) => s.severity)) ? 1 : 0);
}

config = loadConfig(opts);
loadShared();

// Batch: collect one entry per input. A bad file/line becomes an error
// entry (shown in the summary, exit 2) instead of aborting the queue.
const entries: BatchEntryInput[] = [];
for (const input of opts.inputs) {
  if (input === "-") {
    let raw: string;
    try {
      raw = readInput("-");
    } catch (err) {
      if (err instanceof InputError) fail(err.message);
      throw err;
    }
    const lines = raw.split(/\r?\n/);
    let sawPr = false;
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      sawPr = true;
      try {
        entries.push({ id: `stdin:${i + 1}`, pr: applyShared(parsePr(line)) });
      } catch (err) {
        if (err instanceof InputError)
          entries.push({ id: `stdin:${i + 1}`, error: err.message });
        else throw err;
      }
    });
    if (!sawPr && opts.inputs.length === 1)
      fail('stdin contained no PRs (expected NDJSON: one PR JSON object per line).');
    if (!sawPr)
      entries.push({ id: "stdin", error: "stdin contained no PRs (expected NDJSON: one PR JSON object per line)" });
    continue;
  }
  try {
    entries.push({ id: input, pr: applyShared(parsePr(readInput(input))) });
  } catch (err) {
    if (err instanceof InputError) entries.push({ id: input, error: err.message });
    else throw err;
  }
}
if (entries.length === 0) fail("batch mode needs at least one PR.");

let batch;
try {
  batch = analyzeBatch(entries, config);
} catch (err) {
  if (err instanceof ConfigError) fail(`invalid config: ${err.message}`);
  throw err;
}
console.log(
  opts.format === "json"
    ? JSON.stringify(batch, null, 2)
    : opts.format === "github"
      ? renderBatchGithubAnnotations(batch)
      : renderBatchSummary(batch),
);

// Input errors (2) take precedence over --fail-on (1): with part of the
// queue unanalyzed, "a threshold tripped" is not the headline result.
if (batch.errors > 0) process.exit(2);
const tripped = batch.results.some(
  (r) => r.analysis && failOnTripped(r.analysis.signals.map((s) => s.severity)),
);
process.exit(tripped ? 1 : 0);
