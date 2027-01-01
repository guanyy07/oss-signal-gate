#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import {
  analyzePr,
  parseSignalGateYaml,
  renderCard,
  resolveConfig,
  ConfigError,
  YamlError,
  VERSION,
  type PullRequestInput,
} from "./index.js";

const HELP = `oss-signal-gate ${VERSION} — explainable, deterministic PR signals for maintainers.
No AI-detection guessing, never auto-closes/comments/labels, no single
score, no LLM judging PR claims. Output is one card (Markdown or JSON).

Usage:
  oss-signal-gate <pr.json|-> [options]
  cat pr.json | oss-signal-gate - [options]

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
  --format md|json       Output format (default: md; "markdown" also works)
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
  1  --fail-on severity reached
  2  bad usage, unreadable/invalid input, or invalid config
`;

function fail(message: string): never {
  console.error(`oss-signal-gate: error: ${message}`);
  console.error("Run with --help for usage.");
  process.exit(2);
}

interface Options {
  input?: string;
  format: "md" | "json";
  failOn: "alert" | "warn" | "never";
  configPath?: string;
  gitattributesPath?: string;
  codeownersPath?: string;
  noConfig: boolean;
}

function parseArgs(args: string[]): Options {
  const opts: Options = { format: "md", failOn: "never", noConfig: false };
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
      else fail(`--format must be "md" or "json", got "${v}".`);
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
    } else if (opts.input === undefined) {
      opts.input = arg;
    } else {
      fail(`unexpected extra argument "${arg}" (only one input file).`);
    }
  }
  return opts;
}

function readInput(path: string): string {
  try {
    return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read input "${path}": ${(err as Error).message}`);
  }
}

function parsePr(raw: string): PullRequestInput {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    fail(`input is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    fail('input must be a JSON object like { "title": ..., "body": ..., "files": [...] }.');
  const pr = data as Record<string, unknown>;
  if (typeof pr.title !== "string") fail('input "title" must be a string.');
  if (pr.body !== undefined && pr.body !== null && typeof pr.body !== "string")
    fail('input "body" must be a string or null.');
  if (pr.gitattributes !== undefined && pr.gitattributes !== null &&
      typeof pr.gitattributes !== "string")
    fail('input "gitattributes" must be a string or null.');
  if (pr.codeowners !== undefined && pr.codeowners !== null &&
      typeof pr.codeowners !== "string")
    fail('input "codeowners" must be a string or null.');
  if (pr.contributorHistory !== undefined && pr.contributorHistory !== null) {
    const h = pr.contributorHistory;
    if (typeof h !== "object" || Array.isArray(h))
      fail('input "contributorHistory" must be an object or null.');
    const history = h as Record<string, unknown>;
    for (const key of ["priorPrs", "priorMergedPrs", "accountAgeDays"] as const) {
      const v = history[key];
      if (v !== undefined &&
          (typeof v !== "number" || !Number.isFinite(v) || v < 0 ||
           !Number.isInteger(v)))
        fail(`input contributorHistory.${key} must be a non-negative integer.`);
    }
    if (history.firstPr !== undefined && typeof history.firstPr !== "boolean")
      fail('input contributorHistory.firstPr must be true or false.');
  }
  if (!Array.isArray(pr.files)) fail('input "files" must be an array.');
  for (const [i, f] of pr.files.entries()) {
    if (typeof f !== "object" || f === null) fail(`input files[${i}] must be an object.`);
    const file = f as Record<string, unknown>;
    if (typeof file.filename !== "string" || file.filename === "")
      fail(`input files[${i}].filename must be a non-empty string.`);
    for (const key of ["additions", "deletions"] as const) {
      const v = file[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0))
        fail(`input files[${i}].${key} must be a non-negative number.`);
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
    if (/\.ya?ml$/i.test(path)) return parseSignalGateYaml(raw!);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw!);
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
if (!opts.input) fail("missing input file (or \"-\" for stdin).");

const pr = parsePr(readInput(opts.input));
if (opts.gitattributesPath) {
  try {
    pr.gitattributes = readFileSync(opts.gitattributesPath, "utf8");
  } catch (err) {
    fail(`cannot read gitattributes "${opts.gitattributesPath}": ${(err as Error).message}`);
  }
}
if (opts.codeownersPath) {
  try {
    pr.codeowners = readFileSync(opts.codeownersPath, "utf8");
  } catch (err) {
    fail(`cannot read codeowners "${opts.codeownersPath}": ${(err as Error).message}`);
  }
}
const config = loadConfig(opts);
let analysis;
try {
  analysis = analyzePr(pr, config);
} catch (err) {
  if (err instanceof ConfigError) fail(`invalid config: ${err.message}`);
  throw err;
}

console.log(opts.format === "json" ? JSON.stringify(analysis, null, 2) : renderCard(pr, analysis));

const tripped = analysis.signals.some((s) =>
  opts.failOn === "alert"
    ? s.severity === "alert"
    : opts.failOn === "warn"
      ? s.severity === "warn" || s.severity === "alert"
      : false,
);
process.exit(tripped ? 1 : 0);
