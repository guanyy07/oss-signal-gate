#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import {
  analyzePr,
  renderCard,
  resolveConfig,
  ConfigError,
  VERSION,
  type PullRequestInput,
} from "./index.js";

const HELP = `oss-signal-gate ${VERSION} — explainable, deterministic PR signals for maintainers.
No AI-detection guessing, no auto-close, no single score.

Usage:
  oss-signal-gate <pr.json|-> [options]
  cat pr.json | oss-signal-gate - [options]

Input:
  A JSON file (or "-" for stdin) shaped like the GitHub API:
  { "title": "...", "body": "...", "files": [
      { "filename": "src/a.ts", "additions": 10, "deletions": 2 } ] }
  Extra GitHub fields are ignored. "body" may be null.

Options:
  --format md|json       Output format (default: md; "markdown" also works)
  --fail-on alert|warn|never
                         Exit 1 when a signal at/above this severity fires
                         (default: never). The card is printed either way.
  --config <path>        Config JSON file (see below)
  --no-config            Do not auto-load ./.oss-signal-gate.json
  -h, --help             Show this help and exit 0
  --version              Print version and exit 0

Config:
  Without --config, ./.oss-signal-gate.json is loaded if present.
  Example:
  {
    "thresholds": { "large": { "files": 20, "lines": 800 },
                    "huge":  { "files": 50, "lines": 2000 },
                    "generatedHeavy": { "minLines": 500, "minShare": 0.8 },
                    "heavyDeletions": { "minDeletions": 200, "ratio": 4 } },
    "ignorePaths": ["dist/**", "**/*.snap"],
    "disableSignals": ["no-linked-issue"],
    "requireTests": true,
    "minTitleLength": 10,
    "minBodyLength": 20
  }
  Unknown keys / signal ids are errors, not silently ignored.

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
    } else if (arg === "--no-config") {
      opts.noConfig = true;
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
  if (!path && !opts.noConfig && existsSync(".oss-signal-gate.json"))
    path = ".oss-signal-gate.json";
  if (!path) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read config "${path}": ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw!);
  } catch (err) {
    fail(`config "${path}" is not valid JSON: ${(err as Error).message}`);
  }
  try {
    return resolveConfig(parsed);
  } catch (err) {
    if (err instanceof ConfigError) fail(`invalid config "${path}": ${err.message}`);
    throw err;
  }
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.input) fail("missing input file (or \"-\" for stdin).");

const pr = parsePr(readInput(opts.input));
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
