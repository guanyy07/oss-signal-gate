import { parseYamlSubset, YamlError } from "./yaml.js";

export { parseYamlSubset, YamlError };
export const VERSION = "1.1.0";

/**
 * Hard restraint, by design and not configurable: signal-gate NEVER
 * auto-closes, auto-labels, or comments on a PR, and never uses an LLM
 * (or any model) to judge PR claims. It writes one card to the job
 * summary (or JSON) and stops. Config keys or CLI flags asking for any
 * of those are errors, not options — see resolveConfig / the CLI.
 */
export const NEVER_AUTO_CLOSES = true as const;

export interface PrFile {
  filename: string;
  additions: number;
  deletions: number;
  status?: string;
  /**
   * GitHub API field: the path before a rename (`status: "renamed"`).
   * Path-identity signals (CI, dependency manifests, binary files,
   * repo constraints, CODEOWNERS) judge BOTH ends of a rename: renaming
   * `.github/workflows/ci.yml` to `ci.yml.disabled` disables CI exactly
   * like deleting it, and moving a file out of a forbidden/sensitive/
   * owned path must not escape the check that deleting it would trip.
   * Volume signals still judge the new path only, with one exception:
   * an edited rename reports its deletions, so `tests-removed` applies
   * its line threshold to a test file renamed out of the test path,
   * exactly as deleting it would. A pure rename reports no line count,
   * so no line threshold can honestly apply to it.
   */
  previous_filename?: string;
}

export interface PullRequestInput {
  title: string;
  body?: string | null;
  files: PrFile[];
  /** GitHub API field: PR number. Only used to label batch rows (`#123`). */
  number?: number;
  /** GitHub API field: total changed files. Used to detect the 3,000-file cap. */
  changed_files?: number;
  user?: { login?: string; type?: string } | null;
  /** GitHub API field: FIRST_TIME_CONTRIBUTOR / FIRST_TIMER / NONE / CONTRIBUTOR / MEMBER / … */
  author_association?: string | null;
  /**
   * Text of the repo-root `.gitattributes` (from the PR's BASE branch,
   * never the head: a PR must not mark its own code generated to dodge
   * the size signals). `linguist-generated` paths count as generated;
   * `-linguist-generated` / `=false` explicitly overrides the built-in
   * generated heuristic. CI/binary signals still see every file.
   */
  gitattributes?: string | null;
  /**
   * Text of the repo's CODEOWNERS file (from the PR's BASE branch,
   * never the head: a PR must not rewrite ownership to dodge owner
   * review). Only consulted when `repoConstraints.codeowners` is true
   * in config; `undefined`/`null` then means "enabled but no file was
   * supplied/found" and is reported, never silently treated as checked.
   * An empty string is a present-but-empty file (owns nothing).
   */
  codeowners?: string | null;
  /**
   * Contributor history in THIS repository, supplied by the caller (the
   * Action fetches it from the Search API when its `contributor-history`
   * input is on; CLI/library callers put it in the PR JSON). Only
   * consulted when `contributorHistory.enabled` is true in config;
   * supplied-but-disabled changes nothing, and enabled-but-absent warns
   * instead of silently passing (same contract as CODEOWNERS).
   */
  contributorHistory?: ContributorHistory | null;
}

/**
 * What the author has done in this repository before this PR. Every
 * field is optional; supply what you know. Counts are authoritative
 * when present (`firstPr` is only a fallback for callers who know the
 * flag but not the counts), and unknown stays unknown — signal-gate
 * never guesses a track record it was not given.
 */
export interface ContributorHistory {
  /** PRs the author opened in this repository before this one. */
  priorPrs?: number;
  /** Of those, how many were merged. */
  priorMergedPrs?: number;
  /** True when this is the author's first PR here (counts unknown). */
  firstPr?: boolean;
  /** Age of the author's GitHub account in days, at PR creation. */
  accountAgeDays?: number;
}

export type SignalSeverity = "info" | "warn" | "alert";

export interface Signal {
  id: SignalId;
  severity: SignalSeverity;
  title: string;
  detail: string;
}

export const SIGNAL_IDS = [
  "huge-diff",
  "large-diff",
  "code-without-tests",
  "empty-description",
  "no-verification",
  "no-linked-issue",
  "docs-only-fix",
  "vague-title",
  "tests-only",
  "tests-removed",
  "ci-workflow-changed",
  "binary-files",
  "generated-heavy",
  "heavy-deletions",
  "files-truncated",
  "deps-changed",
  "forbidden-paths",
  "sensitive-paths",
  "codeowners-review",
  "first-pr",
  "first-pr-large-diff",
  "contributor-history-unavailable",
] as const;
export type SignalId = (typeof SIGNAL_IDS)[number];

export interface Threshold {
  files: number;
  lines: number;
}

/**
 * One per-path rule (monorepos): counted files whose path matches
 * `pattern` are judged as their own bucket against these thresholds
 * instead of the global ones — e.g. `docs/**` lenient, `packages/core/**`
 * strict. Unset fields inherit the global config at resolve time, so a
 * resolved rule always carries its effective values. Only the counted-file
 * signals are per-path (`large-diff`/`huge-diff`, `heavy-deletions`,
 * `code-without-tests`); generated files stay excluded via the
 * generated/`linguist-generated` handling, and CI/binary/deps signals are
 * unchanged. See README "Per-path thresholds".
 */
export interface PathThresholdRule {
  /** Normalized repo-relative glob (see resolveConfig for validation). */
  pattern: string;
  thresholds: {
    large: Threshold;
    huge: Threshold;
    heavyDeletions: { minDeletions: number; ratio: number };
  };
  /** Whether surviving code in this bucket requires a touched test file. */
  requireTests: boolean;
}

/**
 * Repo constraint checks (opt-in, default off): paths the repo declares
 * off-limits or sensitive, plus optional CODEOWNERS owner-review
 * routing. Patterns use the same glob dialect and validation as
 * per-path rules. Unlike counted-file signals, constraints see every
 * visible file — generated, pure-rename, and deleted files included,
 * and a rename is judged on both its old and new path — because the
 * constraint is about the path, not review volume
 * (`ignorePaths` still removes a file from every signal, constraints
 * included). These are risk/policy signals: newcomer-friendly softening
 * and the bot exemption never apply.
 */
export interface RepoConstraints {
  /** Globs that must not be touched; a hit is an alert. */
  forbiddenPaths: string[];
  /** Globs that need designated/sensitive review; a hit is a warn. */
  sensitivePaths: string[];
  /**
   * When true, parse the supplied CODEOWNERS text (base branch) and
   * report which owners should review the touched paths (info). This
   * only states who should review; it never claims review happened.
   */
  codeowners: boolean;
}

/**
 * Contributor-history signals (opt-in, default off). The stance, by
 * design: being new is NOT a negative signal. History only adds
 * context (`first-pr`, info) and one combination signal
 * (`first-pr-large-diff`, info) when a large diff arrives with no
 * merged-PR track record here — it changes the suggested response
 * (guide, offer to help split), never the bar: size and risk signals
 * judge everyone identically, and history never raises severity or
 * attention on its own. Bot PRs and insider associations
 * (OWNER/MEMBER/COLLABORATOR) are exempt. Enabled but no history data
 * supplied warns (`contributor-history-unavailable`), never silently
 * passes.
 */
export interface ContributorHistoryConfig {
  enabled: boolean;
}

export interface SignalGateConfig {
  thresholds: {
    large: Threshold;
    huge: Threshold;
    /** generated-heavy fires at/above both: generated lines and their share of all changed lines (0-1). */
    generatedHeavy: { minLines: number; minShare: number };
    /** heavy-deletions fires at/above both: counted deletions and deletions/additions ratio. */
    heavyDeletions: { minDeletions: number; ratio: number };
    /**
     * tests-removed fires when the net test-line loss (removed/gutted
     * test deletions minus surviving test additions) reaches minLines.
     */
    testsRemoved: { minLines: number };
  };
  /**
   * Normalized repo-relative globs excluded from counted stats and
   * every file-based signal. Validated and normalized exactly like
   * per-path / repo-constraint patterns (see normalizeRulePattern):
   * a spelling the dialect cannot express is a config error, never a
   * silently-dead rule that leaves the noisy signal running.
   */
  ignorePaths: string[];
  /**
   * Per-path threshold rules (default none). Opt-in: with no rules the
   * analysis is exactly the global-threshold behaviour. When rules are
   * present, each counted file joins the bucket of its most specific
   * matching rule (or the default bucket) and the size/deletion/test
   * signals are judged per bucket, not on the PR total.
   */
  pathThresholds: PathThresholdRule[];
  /** Repo constraints (default none/off; empty = exactly the old behaviour). */
  repoConstraints: RepoConstraints;
  /** Contributor-history signals (default off; off = exactly the old behaviour). */
  contributorHistory: ContributorHistoryConfig;
  disableSignals: SignalId[];
  /**
   * Global default for code-without-tests; a per-path rule may override
   * it for its bucket in either direction.
   */
  requireTests: boolean;
  minTitleLength: number;
  minBodyLength: number;
  /**
   * Newcomer-friendly thresholds (default true): for first-time
   * contributors (author_association FIRST_TIME_CONTRIBUTOR / FIRST_TIMER
   * / NONE), process nags soften — code-without-tests and
   * empty-description drop from warn to info, and the info-level nags
   * (vague-title, no-verification, no-linked-issue) are suppressed.
   * Risk signals (size, CI, binary, deps) are unchanged: friendly does
   * not mean blind. Set false to judge everyone identically.
   */
  newcomerFriendly: boolean;
}

export const DEFAULT_CONFIG: SignalGateConfig = {
  thresholds: {
    large: { files: 20, lines: 800 },
    huge: { files: 50, lines: 2000 },
    generatedHeavy: { minLines: 500, minShare: 0.8 },
    heavyDeletions: { minDeletions: 200, ratio: 4 },
    testsRemoved: { minLines: 50 },
  },
  ignorePaths: [],
  pathThresholds: [],
  repoConstraints: { forbiddenPaths: [], sensitivePaths: [], codeowners: false },
  contributorHistory: { enabled: false },
  disableSignals: [],
  requireTests: true,
  minTitleLength: 10,
  minBodyLength: 20,
  newcomerFriendly: true,
};

export class ConfigError extends Error {}

const CONFIG_KEYS = new Set([
  "thresholds",
  "ignorePaths",
  "pathThresholds",
  "repoConstraints",
  "contributorHistory",
  "disableSignals",
  "requireTests",
  "minTitleLength",
  "minBodyLength",
  "newcomerFriendly",
]);

/** Keys that ask for behavior signal-gate refuses on principle. */
const FORBIDDEN_KEYS = new Map<string, string>([
  ["autoClose", "signal-gate never auto-closes PRs"],
  ["auto_close", "signal-gate never auto-closes PRs"],
  ["close", "signal-gate never auto-closes PRs"],
  ["autoLabel", "signal-gate never labels PRs"],
  ["auto_label", "signal-gate never labels PRs"],
  ["labels", "signal-gate never labels PRs"],
  ["comment", "signal-gate never comments on PRs (job summary / JSON only, no comment spam)"],
  ["stickyComment", "signal-gate never comments on PRs (job summary / JSON only, no comment spam)"],
  ["llm", "signal-gate never uses an LLM to judge PR claims; signals are deterministic"],
  ["model", "signal-gate never uses an LLM to judge PR claims; signals are deterministic"],
  ["aiDetection", "signal-gate never does AI-authorship detection"],
  ["ai_detection", "signal-gate never does AI-authorship detection"],
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new ConfigError(`"${name}" must be a positive integer, got ${JSON.stringify(value)}.`);
  return value;
}

function nonNegativeInt(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max)
    throw new ConfigError(`"${name}" must be an integer between 0 and ${max}, got ${JSON.stringify(value)}.`);
  return value;
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === ""))
    throw new ConfigError(`"${name}" must be an array of non-empty strings.`);
  return [...(value as string[])];
}

interface SizeThresholds {
  large: Threshold;
  huge: Threshold;
  heavyDeletions: { minDeletions: number; ratio: number };
}

/** Merge `large`/`huge` overrides over `base`; `prefix` names errors. */
function mergeLargeHuge(
  base: { large: Threshold; huge: Threshold },
  input: Record<string, unknown>,
  prefix: string,
): { large: Threshold; huge: Threshold } {
  const out = { large: { ...base.large }, huge: { ...base.huge } };
  for (const tier of ["large", "huge"] as const) {
    const t = input[tier];
    if (t === undefined) continue;
    if (!isRecord(t)) throw new ConfigError(`"${prefix}.${tier}" must be an object.`);
    for (const key of Object.keys(t))
      if (key !== "files" && key !== "lines")
        throw new ConfigError(`Unknown ${prefix}.${tier} key "${key}". Use "files" and/or "lines".`);
    if (t.files !== undefined) out[tier].files = positiveInt(t.files, `${prefix}.${tier}.files`);
    if (t.lines !== undefined) out[tier].lines = positiveInt(t.lines, `${prefix}.${tier}.lines`);
  }
  if (out.large.files >= out.huge.files)
    throw new ConfigError(`"${prefix}.large.files" must be smaller than "${prefix}.huge.files".`);
  if (out.large.lines >= out.huge.lines)
    throw new ConfigError(`"${prefix}.large.lines" must be smaller than "${prefix}.huge.lines".`);
  return out;
}

function mergeHeavyDeletions(
  base: { minDeletions: number; ratio: number },
  input: unknown,
  prefix: string,
): { minDeletions: number; ratio: number } {
  const out = { ...base };
  if (input === undefined) return out;
  if (!isRecord(input)) throw new ConfigError(`"${prefix}" must be an object.`);
  for (const key of Object.keys(input))
    if (key !== "minDeletions" && key !== "ratio")
      throw new ConfigError(`Unknown ${prefix} key "${key}". Use "minDeletions" and/or "ratio".`);
  if (input.minDeletions !== undefined)
    out.minDeletions = positiveInt(input.minDeletions, `${prefix}.minDeletions`);
  if (input.ratio !== undefined) {
    if (typeof input.ratio !== "number" || !Number.isFinite(input.ratio) ||
        input.ratio < 1 || input.ratio > 1000)
      throw new ConfigError(
        `"${prefix}.ratio" must be a number in [1, 1000], got ${JSON.stringify(input.ratio)}.`,
      );
    out.ratio = input.ratio;
  }
  return out;
}

/**
 * Validate and normalize a config glob (per-path, repo-constraint, and
 * ignore-path patterns all share this dialect). Normalization: surrounding
 * whitespace trimmed, `\` becomes `/`, leading `./` stripped, and a
 * trailing `/` means the whole subtree (`docs/` ≡ `docs/**`, same as
 * ignorePaths). Everything the glob dialect cannot express is a config
 * error rather than a silently-dead rule: absolute paths, `..`/`.` path
 * segments, empty segments (`//`), `!` negation, `[...]` character
 * classes, `{a,b}` brace expansion, and `***`.
 */
function normalizeRulePattern(value: unknown, name: string, kind = "per-path"): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new ConfigError(`"${name}" must be a non-empty glob string, got ${JSON.stringify(value)}.`);
  let p = value.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p.startsWith("/"))
    throw new ConfigError(`"${name}" must be repo-relative (no leading "/"), got "${value}".`);
  if (p.startsWith("!"))
    throw new ConfigError(`"${name}": "!" negation is not supported in ${kind} patterns, got "${value}".`);
  if (/[\[\]{}]/.test(p))
    throw new ConfigError(
      `"${name}": character classes "[...]" and brace expansion "{a,b}" are not supported; ` +
      `use "*", "**" and "?" (got "${value}").`,
    );
  if (p.includes("***"))
    throw new ConfigError(`"${name}": "***" is not a glob; use "*" (within a path segment) or "**" (across segments), got "${value}".`);
  if (p.includes("//"))
    throw new ConfigError(`"${name}" must not contain empty path segments ("//"), got "${value}".`);
  for (const segment of p.split("/"))
    if (segment === ".." || segment === ".")
      throw new ConfigError(`"${name}" must not contain "${segment}" path segments, got "${value}".`);
  if (p.endsWith("/")) p = `${p}**`;
  if (p === "") throw new ConfigError(`"${name}" must be a non-empty glob string, got ${JSON.stringify(value)}.`);
  return p;
}

/**
 * Parse the `pathThresholds` array against the already-resolved global
 * config (rules inherit unset fields from it). Strict like the rest of
 * the config: unknown fields, a rule with no override at all, and
 * duplicate patterns (after normalization) are errors, never ignored.
 */
function resolvePathThresholds(input: unknown, cfg: SignalGateConfig): PathThresholdRule[] {
  if (!Array.isArray(input))
    throw new ConfigError('"pathThresholds" must be an array of rules like [{ "pattern": "docs/**", "requireTests": false }].');
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const name = `pathThresholds[${i}]`;
    if (!isRecord(raw)) throw new ConfigError(`"${name}" must be an object with a "pattern".`);
    for (const key of Object.keys(raw)) {
      const forbidden = FORBIDDEN_KEYS.get(key);
      if (forbidden)
        throw new ConfigError(`Config key "${name}.${key}" is not supported: ${forbidden}. This is a hard design rule, not a setting.`);
      if (!["pattern", "thresholds", "requireTests"].includes(key))
        throw new ConfigError(`Unknown ${name} key "${key}". Use "pattern", "thresholds" and/or "requireTests".`);
    }
    if (raw.pattern === undefined) throw new ConfigError(`"${name}.pattern" is required.`);
    const pattern = normalizeRulePattern(raw.pattern, `${name}.pattern`);
    if (seen.has(pattern))
      throw new ConfigError(`Duplicate per-path pattern "${pattern}" in "pathThresholds"; merge the rules for one pattern into one.`);
    seen.add(pattern);
    let thresholds: SizeThresholds = {
      large: { ...cfg.thresholds.large },
      huge: { ...cfg.thresholds.huge },
      heavyDeletions: { ...cfg.thresholds.heavyDeletions },
    };
    if (raw.thresholds !== undefined) {
      if (!isRecord(raw.thresholds)) throw new ConfigError(`"${name}.thresholds" must be an object.`);
      for (const key of Object.keys(raw.thresholds))
        if (!["large", "huge", "heavyDeletions"].includes(key))
          throw new ConfigError(
            `Unknown ${name}.thresholds key "${key}". Use "large", "huge" and/or "heavyDeletions" ` +
            `(generated-file handling is not per-path; see linguist-generated / ignorePaths).`,
          );
      thresholds = {
        ...mergeLargeHuge(thresholds, raw.thresholds, `${name}.thresholds`),
        heavyDeletions: mergeHeavyDeletions(
          thresholds.heavyDeletions, raw.thresholds.heavyDeletions, `${name}.thresholds.heavyDeletions`),
      };
    }
    // A rule must actually override something (empty objects do not
    // count); explicitly restating the global values is allowed, since
    // splitting a bucket out at the same bar can be deliberate.
    const hasThresholdOverride = isRecord(raw.thresholds) &&
      ["large", "huge", "heavyDeletions"].some((tier) => {
        const t = (raw.thresholds as Record<string, unknown>)[tier];
        return isRecord(t) && Object.keys(t).length > 0;
      });
    if (!hasThresholdOverride && raw.requireTests === undefined)
      throw new ConfigError(
        `"${name}" ("${pattern}") sets neither "thresholds" nor "requireTests"; ` +
        `a rule with no override would only split the bucket, so it is treated as a mistake.`,
      );
    let requireTests = cfg.requireTests;
    if (raw.requireTests !== undefined) {
      if (typeof raw.requireTests !== "boolean")
        throw new ConfigError(`"${name}.requireTests" must be true or false.`);
      requireTests = raw.requireTests;
    }
    return { pattern, thresholds, requireTests };
  });
}

/**
 * Parse `repoConstraints` strictly, like the rest of the config:
 * unknown fields (including the refused auto-close/comment/LLM keys),
 * invalid globs, and duplicate patterns within one list are errors,
 * never silently ignored — a typo must not quietly un-forbid a path.
 * The same pattern may appear in both lists (overlap is deliberate).
 */
function resolveRepoConstraints(input: unknown): RepoConstraints {
  if (!isRecord(input))
    throw new ConfigError(
      '"repoConstraints" must be an object like { "forbiddenPaths": ["vendor/**"], ' +
      '"sensitivePaths": ["src/auth/**"], "codeowners": true }.');
  for (const key of Object.keys(input)) {
    const forbidden = FORBIDDEN_KEYS.get(key);
    if (forbidden)
      throw new ConfigError(`Config key "repoConstraints.${key}" is not supported: ${forbidden}. This is a hard design rule, not a setting.`);
    if (!["forbiddenPaths", "sensitivePaths", "codeowners"].includes(key))
      throw new ConfigError(
        `Unknown repoConstraints key "${key}". Use "forbiddenPaths", "sensitivePaths" and/or "codeowners".`);
  }
  const patterns = (value: unknown, name: "forbiddenPaths" | "sensitivePaths"): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value))
      throw new ConfigError(`"repoConstraints.${name}" must be an array of glob strings.`);
    const seen = new Set<string>();
    return value.map((raw, i) => {
      const pattern = normalizeRulePattern(raw, `repoConstraints.${name}[${i}]`, "repo-constraint");
      if (seen.has(pattern))
        throw new ConfigError(
          `Duplicate pattern "${pattern}" in "repoConstraints.${name}"; list each pattern once.`);
      seen.add(pattern);
      return pattern;
    });
  };
  let codeowners = false;
  if (input.codeowners !== undefined) {
    if (typeof input.codeowners !== "boolean")
      throw new ConfigError('"repoConstraints.codeowners" must be true or false.');
    codeowners = input.codeowners;
  }
  return {
    forbiddenPaths: patterns(input.forbiddenPaths, "forbiddenPaths"),
    sensitivePaths: patterns(input.sensitivePaths, "sensitivePaths"),
    codeowners,
  };
}

/**
 * Parse `contributorHistory` strictly, like the rest of the config:
 * unknown fields (including the refused auto-close/comment/LLM keys)
 * and a non-boolean `enabled` are errors, never silently ignored — a
 * typo must not quietly turn history signals on or off.
 */
function resolveContributorHistory(input: unknown): ContributorHistoryConfig {
  if (!isRecord(input))
    throw new ConfigError(
      '"contributorHistory" must be an object like { "enabled": true }.');
  for (const key of Object.keys(input)) {
    const forbidden = FORBIDDEN_KEYS.get(key);
    if (forbidden)
      throw new ConfigError(`Config key "contributorHistory.${key}" is not supported: ${forbidden}. This is a hard design rule, not a setting.`);
    if (key !== "enabled")
      throw new ConfigError(
        `Unknown contributorHistory key "${key}". The only key is "enabled" ` +
        `(individual history signals can be turned off via "disableSignals").`);
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new ConfigError('"contributorHistory.enabled" must be true or false.');
  return { enabled: input.enabled === true };
}

/**
 * Merge a partial user config over the defaults, validating strictly.
 * Unknown keys and unknown signal ids are errors, never silently ignored:
 * a typo like "disabelSignals" must not leave a noisy signal running.
 */
export function resolveConfig(input?: unknown): SignalGateConfig {
  if (input === undefined || input === null) return structuredClone(DEFAULT_CONFIG);
  if (!isRecord(input)) throw new ConfigError("Config must be a JSON object.");
  for (const key of Object.keys(input)) {
    const forbidden = FORBIDDEN_KEYS.get(key);
    if (forbidden)
      throw new ConfigError(
        `Config key "${key}" is not supported: ${forbidden}. This is a hard design rule, not a setting.`,
      );
    if (!CONFIG_KEYS.has(key))
      throw new ConfigError(
        `Unknown config key "${key}". Known keys: ${[...CONFIG_KEYS].join(", ")}.`,
      );
  }

  const cfg = structuredClone(DEFAULT_CONFIG);

  if (input.thresholds !== undefined) {
    if (!isRecord(input.thresholds)) throw new ConfigError('"thresholds" must be an object.');
    for (const key of Object.keys(input.thresholds))
      if (!["large", "huge", "generatedHeavy", "heavyDeletions", "testsRemoved"].includes(key))
        throw new ConfigError(
          `Unknown thresholds key "${key}". Use "large", "huge", "generatedHeavy", "heavyDeletions" and/or "testsRemoved".`,
        );
    const size = mergeLargeHuge(cfg.thresholds, input.thresholds, "thresholds");
    cfg.thresholds.large = size.large;
    cfg.thresholds.huge = size.huge;

    const gh = input.thresholds.generatedHeavy;
    if (gh !== undefined) {
      if (!isRecord(gh)) throw new ConfigError('"thresholds.generatedHeavy" must be an object.');
      for (const key of Object.keys(gh))
        if (key !== "minLines" && key !== "minShare")
          throw new ConfigError(`Unknown thresholds.generatedHeavy key "${key}". Use "minLines" and/or "minShare".`);
      if (gh.minLines !== undefined)
        cfg.thresholds.generatedHeavy.minLines = positiveInt(gh.minLines, "thresholds.generatedHeavy.minLines");
      if (gh.minShare !== undefined) {
        if (typeof gh.minShare !== "number" || !Number.isFinite(gh.minShare) ||
            gh.minShare <= 0 || gh.minShare > 1)
          throw new ConfigError(
            `"thresholds.generatedHeavy.minShare" must be a number in (0, 1], got ${JSON.stringify(gh.minShare)}.`,
          );
        cfg.thresholds.generatedHeavy.minShare = gh.minShare;
      }
    }
    cfg.thresholds.heavyDeletions = mergeHeavyDeletions(
      cfg.thresholds.heavyDeletions, input.thresholds.heavyDeletions, "thresholds.heavyDeletions");

    const tr = input.thresholds.testsRemoved;
    if (tr !== undefined) {
      if (!isRecord(tr)) throw new ConfigError('"thresholds.testsRemoved" must be an object.');
      for (const key of Object.keys(tr))
        if (key !== "minLines")
          throw new ConfigError(`Unknown thresholds.testsRemoved key "${key}". Use "minLines".`);
      if (tr.minLines !== undefined)
        cfg.thresholds.testsRemoved.minLines = positiveInt(tr.minLines, "thresholds.testsRemoved.minLines");
    }
  }

  if (input.ignorePaths !== undefined) {
    if (!Array.isArray(input.ignorePaths))
      throw new ConfigError('"ignorePaths" must be an array of glob strings.');
    cfg.ignorePaths = input.ignorePaths.map((raw, i) =>
      normalizeRulePattern(raw, `ignorePaths[${i}]`, "ignore-path"));
  }

  if (input.disableSignals !== undefined) {
    const ids = stringArray(input.disableSignals, "disableSignals");
    for (const id of ids)
      if (!(SIGNAL_IDS as readonly string[]).includes(id))
        throw new ConfigError(
          `Unknown signal id "${id}" in "disableSignals". Known ids: ${SIGNAL_IDS.join(", ")}.`,
        );
    cfg.disableSignals = ids as SignalId[];
  }

  if (input.requireTests !== undefined) {
    if (typeof input.requireTests !== "boolean")
      throw new ConfigError('"requireTests" must be true or false.');
    cfg.requireTests = input.requireTests;
  }
  if (input.minTitleLength !== undefined)
    cfg.minTitleLength = nonNegativeInt(input.minTitleLength, "minTitleLength", 200);
  if (input.minBodyLength !== undefined)
    cfg.minBodyLength = nonNegativeInt(input.minBodyLength, "minBodyLength", 10000);
  if (input.newcomerFriendly !== undefined) {
    if (typeof input.newcomerFriendly !== "boolean")
      throw new ConfigError('"newcomerFriendly" must be true or false.');
    cfg.newcomerFriendly = input.newcomerFriendly;
  }
  // Last: rules inherit unset thresholds/requireTests from the globals
  // resolved above, whatever order the keys appear in the config file.
  if (input.pathThresholds !== undefined)
    cfg.pathThresholds = resolvePathThresholds(input.pathThresholds, cfg);
  if (input.repoConstraints !== undefined)
    cfg.repoConstraints = resolveRepoConstraints(input.repoConstraints);
  if (input.contributorHistory !== undefined)
    cfg.contributorHistory = resolveContributorHistory(input.contributorHistory);

  return cfg;
}


const YAML_KEY_ALIASES: Record<string, string> = {
  ignore_paths: "ignorePaths",
  path_thresholds: "pathThresholds",
  repo_constraints: "repoConstraints",
  contributor_history: "contributorHistory",
  forbidden_paths: "forbiddenPaths",
  sensitive_paths: "sensitivePaths",
  disable_signals: "disableSignals",
  require_tests: "requireTests",
  min_title_length: "minTitleLength",
  min_body_length: "minBodyLength",
  newcomer_friendly: "newcomerFriendly",
  generated_heavy: "generatedHeavy",
  heavy_deletions: "heavyDeletions",
  tests_removed: "testsRemoved",
  min_lines: "minLines",
  min_share: "minShare",
  min_deletions: "minDeletions",
};
function aliasKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(aliasKeys);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[YAML_KEY_ALIASES[k] ?? k] = aliasKeys(v);
  return out;
}

/**
 * Parse `.signal-gate.yml` text into a validated config. Rules live in
 * the repo, external to the action, so maintainers tune thresholds
 * without forking anything. snake_case keys are accepted in YAML
 * (ignore_paths, require_tests, …) alongside the camelCase JSON names.
 * Throws ConfigError (bad rules) or YamlError (bad YAML subset syntax).
 */
export function parseSignalGateYaml(text: string): SignalGateConfig {
  return resolveConfig(aliasKeys(parseYamlSubset(text)));
}

/**
 * Minimal glob matcher (zero dependencies). Supported: `**` (any chars,
 * including `/`), `*` (any chars except `/`), `?` (one char except `/`).
 * A pattern with no `/` matches the basename at any depth, so `*.snap`
 * works as expected. Matching is case-sensitive; paths use `/`.
 */
/**
 * Compile a glob once; hot paths (ignorePaths over thousands of files) reuse it.
 * Matching is a dynamic-programming wildcard match, NOT a translated regex:
 * patterns like `a*a*a*a*b` against a long filename backtrack exponentially
 * as a regex (measured >1s for 40 chars), and ignorePaths is config an
 * attacker-controlled PR could influence in some setups. DP is O(tokens x
 * path length) with no backtracking blowup.
 */
type GlobToken =
  | { kind: "lit"; ch: string }
  | { kind: "star" }        // *   any chars except /
  | { kind: "any" }         // **  any chars including /
  | { kind: "dirs" }        // **/ zero or more leading directories
  | { kind: "q" };          // ?   one char except /
export function compileGlob(pattern: string): (path: string) => boolean {
  const pat = pattern.endsWith("/") ? `${pattern}**` : pattern;
  const basenameOnly = !pat.includes("/");
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") { tokens.push({ kind: "dirs" }); i += 2; }
        else { tokens.push({ kind: "any" }); i += 1; }
      } else tokens.push({ kind: "star" });
    } else if (c === "?") tokens.push({ kind: "q" });
    else tokens.push({ kind: "lit", ch: c });
  }
  return (path: string) => {
    const target = basenameOnly ? (path.split("/").pop() ?? path) : path;
    // prev[j] = tokens processed so far match target.slice(0, j)
    let prev = new Array<boolean>(target.length + 1).fill(false);
    prev[0] = true;
    for (const tok of tokens) {
      const cur = new Array<boolean>(target.length + 1).fill(false);
      // prevPrefix[j] = any prev[k] for k <= j (for the `dirs` token).
      const prevPrefix = new Array<boolean>(target.length + 1).fill(false);
      for (let j = 0; j <= target.length; j++)
        prevPrefix[j] = prev[j] || (j > 0 && prevPrefix[j - 1]);
      for (let j = 0; j <= target.length; j++) {
        if (tok.kind === "lit") cur[j] = j > 0 && prev[j - 1] && target[j - 1] === tok.ch;
        else if (tok.kind === "q") cur[j] = j > 0 && prev[j - 1] && target[j - 1] !== "/";
        else if (tok.kind === "star")
          cur[j] = prev[j] || (j > 0 && cur[j - 1] && target[j - 1] !== "/");
        else if (tok.kind === "any") cur[j] = prev[j] || (j > 0 && cur[j - 1]);
        else // dirs: match empty, or consume up to and including a /
          cur[j] = prev[j] || (j > 0 && target[j - 1] === "/" && prevPrefix[j - 1]);
      }
      prev = cur;
    }
    return prev[target.length];
  };
}

export function matchGlob(pattern: string, path: string): boolean {
  return compileGlob(pattern)(path);
}

/** Per-bucket accounting, present only when per-path rules are configured. */
export interface PathRuleStats {
  /** The rule's pattern, or null for the default (no rule matched) bucket. */
  pattern: string | null;
  countedFiles: number;
  additions: number;
  deletions: number;
  /** Effective values this bucket was judged against. */
  requireTests: boolean;
  thresholds: PathThresholdRule["thresholds"];
}

/** Repo-constraint accounting, present only when constraints are configured. */
export interface RepoConstraintStats {
  forbiddenFiles: number;
  sensitiveFiles: number;
  /** Present only when `repoConstraints.codeowners` is true. */
  codeownersFiles?: number;
  /** Distinct owners across touched paths, first-seen order. */
  codeownersOwners?: string[];
  /** True when CODEOWNERS checking was enabled but no text was supplied. */
  codeownersMissing?: boolean;
  /** Invalid CODEOWNERS line numbers (whole file then counts as invalid). */
  codeownersInvalidLines?: number[];
}

/**
 * Contributor-history accounting, present only when history signals are
 * enabled. Fields mirror the normalized input (counts clamped/floored,
 * merged never above prior, first-PR derived from counts when present);
 * absent fields were not supplied and were not guessed.
 */
export interface ContributorHistoryStats {
  priorPrs?: number;
  priorMergedPrs?: number;
  /** Derived first-PR state; absent only when `missing` is true. */
  firstPr?: boolean;
  accountAgeDays?: number;
  /** True when history was enabled but no usable history data was supplied. */
  missing?: boolean;
}

export interface Analysis {
  signals: Signal[];
  attention: "low" | "medium" | "high";
  stats: {
    files: number;
    countedFiles: number;
    ignoredFiles: number;
    generatedFiles: number;
    /** Pure renames (status "renamed", zero line changes), excluded from counted stats. */
    renamedFiles: number;
    binaryFiles: number;
    /** True when newcomer-friendly thresholds were applied to this PR. */
    newcomer: boolean;
    additions: number;
    deletions: number;
    categories: Record<string, number>;
    /**
     * One entry per configured per-path rule (declaration order) plus the
     * default bucket last — including zero-count buckets, so an unused
     * rule is visible. Absent entirely when no per-path rules are
     * configured, keeping the default output unchanged.
     */
    pathRules?: PathRuleStats[];
    /**
     * Present only when repo constraints are configured (a non-empty
     * forbidden/sensitive list or CODEOWNERS checking on), keeping the
     * default output unchanged.
     */
    repoConstraints?: RepoConstraintStats;
    /**
     * Present only when `contributorHistory.enabled` is true, keeping
     * the default output unchanged.
     */
    contributorHistory?: ContributorHistoryStats;
  };
}

const GENERATED =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|go\.work\.sum|composer\.lock|Gemfile\.lock|poetry\.lock)$|\.lock$|(^|\/)bun\.lockb$|\.snap$|(^|\/)(vendor|generated|__generated__|__snapshots__)\/|\.pb\.go$|_generated\.[a-z]+$|zz_generated\./;
// Note: *.min.js is deliberately NOT generated — a minified-only change with
// no source change is exactly where a backdoor would hide; it counts as code.
const TEST_FILE =
  /(^|\/)(test|tests|__tests__|spec|fixtures?|testdata|__mocks__|e2e|integration-tests?)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|_spec\.[a-z]+$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$|(Test|Tests|IT)\.(java|kt|cs|scala)$/i;
const DOC_FILE =
  /\.(md|mdx|rst|txt|adoc|pod)$|(^|\/)docs?\/|(^|\/)(README|CHANGELOG|CHANGES|CONTRIBUTING|AUTHORS)(\.[a-z]+)?$/i;
const LEGAL_FILE = /(^|\/)(LICENSE|LICENCE|COPYING|NOTICE)([-.][a-z0-9.-]+)?$/i;
const DEPS_FILE =
  /(^|\/)(package\.json|go\.mod|go\.work|Gemfile|Pipfile|composer\.json|Cargo\.toml|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|Podfile|pubspec\.yaml|mix\.exs)$|(^|\/)requirements[^/]*\.txt$|\.csproj$/i;
// Any *.gradle(.kts) is a Gradle build script (config.gradle, versions
// catalogs-in-code, …), not product code demanding unit tests; the
// canonical build.gradle stays "deps" because DEPS_FILE is checked
// first. Wrapper scripts (gradlew/mvnw) are tooling, likewise infra.
// Jenkinsfile and CODEOWNERS are extensionless repo-governance files:
// every other CI file is config by extension, so a Jenkinsfile-only PR
// used to double-warn (ci-workflow-changed + code-without-tests, high
// attention) and a CODEOWNERS-only PR warned code-without-tests, as if
// either were product code needing unit tests.
const INFRA_FILE =
  /(^|\/)(Makefile|Dockerfile(\.[a-z]+)?|CMakeLists\.txt|\.gitignore|\.dockerignore|\.gitattributes|\.editorconfig|Jenkinsfile|CODEOWNERS|[\w.-]+\.gradle(\.kts)?|gradlew(\.bat)?|mvnw(\.cmd)?)$/i;
// requirements_test.txt / test-requirements.txt are dependency manifests,
// not test files: the "_test." test-file pattern must not claim them
// (a bot bumping one read as "tests-only" on home-assistant/core#200787).
const REQUIREMENTS_FILE = /(^|\/)[\w.-]*requirements[\w.-]*\.txt$/i;
const TYPES_FILE = /\.d\.ts$|\.pyi$/i;
const CONFIG_FILE =
  /\.(json|ya?ml|toml|ini|cfg|properties)$|(^|\/)\.[a-z]+rc|(^|\/)[^/]+\.config\.(js|ts|mjs|cjs)$|(^|\/)\.(eslintignore|prettierignore|npmrc|nvmrc|node-version)$/i;
// Only .yml/.yaml directly under workflows/ actually runs on GitHub; a
// README there is documentation, not a workflow change. Composite-action
// directories (.github/actions/**) count except their docs.
const CI_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const CI_ACTION_FILE = /^\.github\/actions\//i;
const DOC_EXT = /\.(md|mdx|rst|txt|adoc)$/i;
const CI_FILE_ALT =
  /(^|\/)(\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitbucket-pipelines\.ya?ml|Jenkinsfile|\.travis\.yml|renovate\.json)$|(^|\/)(\.circleci|\.buildkite|\.gitlab\/ci)\/.*\.ya?ml$|(^|\/)\.github\/(dependabot|renovate)\.ya?ml$/i;
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|avif|ico|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|exe|dll|so|dylib|bin|jar|war|class|wasm|mp3|mp4|mov|woff2?|ttf|otf|eot|parquet|onnx|pyc)$/i;
const EXECUTABLE_EXT = /\.(exe|dll|so|dylib|bin|jar|war|class|wasm|zip|tar|gz|tgz|7z|rar)$/i;

export type FileCategory =
  | "test" | "docs" | "legal" | "deps" | "infra" | "types" | "config" | "code";

// Prose documentation is docs even when its path looks test-shaped:
// "docs/parser.test.md" and "test/README.md" describe tests, they do
// not run as tests — counting them as tests suppressed the
// code-without-tests warning (and the verification check) for code
// changes accompanied only by documentation. The exception is prose
// under a fixture/testdata directory, which is expected-output test
// data (e.g. a golden Markdown rendering), not documentation. Plain
// .txt is deliberately absent: "test/expected.txt" is a golden file.
const PROSE_DOC_FILE =
  /\.(md|mdx|rst|adoc|pod)$|(^|\/)(README|CHANGELOG|CHANGES|CONTRIBUTING|AUTHORS)(\.[a-z]+)?$/i;
const FIXTURE_DIR = /(^|\/)(fixtures?|testdata|__mocks__)\//i;

export function categorize(filename: string): FileCategory {
  if (LEGAL_FILE.test(filename)) return "legal";
  if (PROSE_DOC_FILE.test(filename) && !FIXTURE_DIR.test(filename)) return "docs";
  if (REQUIREMENTS_FILE.test(filename)) return "deps";
  if (TEST_FILE.test(filename)) return "test";
  if (DEPS_FILE.test(filename)) return "deps";
  if (INFRA_FILE.test(filename)) return "infra";
  if (TYPES_FILE.test(filename)) return "types";
  if (DOC_FILE.test(filename)) return "docs";
  if (CONFIG_FILE.test(filename)) return "config";
  return "code";
}

export function isGenerated(filename: string): boolean {
  return GENERATED.test(filename);
}
export function isCiFile(filename: string): boolean {
  if (CI_FILE.test(filename) || CI_FILE_ALT.test(filename)) return true;
  return CI_ACTION_FILE.test(filename) && !DOC_EXT.test(filename);
}
export function isBinaryFile(filename: string): boolean {
  return BINARY_EXT.test(filename);
}

export interface GitattributesRule {
  pattern: string;
  /** true: linguist-generated set; false: explicitly unset; undefined: unspecified. */
  generated: boolean | undefined;
}

/**
 * Parse `.gitattributes` text, keeping only the `linguist-generated`
 * attribute. Lines are `pattern attr attr=value -attr !attr`; `#` lines
 * are comments and `[attr]name …` macro definitions are ignored (a macro
 * that expands to linguist-generated is not resolved — write the
 * attribute out). Malformed lines are skipped, never fatal: a broken
 * attributes file must not break the gate.
 */
export function parseGitattributes(text: string): GitattributesRule[] {
  const rules: GitattributesRule[] = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[attr]")) continue;
    // Pattern may be C-style quoted when it contains spaces.
    let pattern: string, rest: string;
    if (line.startsWith('"')) {
      const end = line.indexOf('"', 1);
      if (end < 0) continue;
      pattern = line.slice(1, end).replace(/\\(.)/g, "$1");
      rest = line.slice(end + 1).trim();
    } else {
      const sp = line.search(/\s/);
      if (sp < 0) continue; // pattern with no attributes: nothing to learn
      pattern = line.slice(0, sp);
      rest = line.slice(sp).trim();
    }
    let generated: boolean | undefined;
    for (const attr of rest.split(/\s+/)) {
      if (attr === "linguist-generated") generated = true;
      else if (attr === "-linguist-generated") generated = false;
      else if (attr === "!linguist-generated") generated = undefined;
      else if (attr.startsWith("linguist-generated=")) {
        const v = attr.slice("linguist-generated=".length).toLowerCase();
        if (v === "true") generated = true;
        else if (v === "false") generated = false;
      }
    }
    if (generated !== undefined || rest.includes("linguist-generated"))
      rules.push({ pattern, generated });
  }
  return rules;
}

/**
 * gitattributes pattern matching (gitignore-style, with the documented
 * differences: no `!` negation, and a directory pattern does not match
 * recursively — use `dir/**`). A pattern with no slash matches the
 * basename at any depth; a leading or middle slash anchors it to the
 * repo root. Supports `*`, `?`, `**` and `[...]` character classes.
 */
function matchGitattributesPattern(pattern: string, path: string): boolean {
  let pat = pattern;
  if (pat.startsWith("/")) pat = pat.slice(1);
  else if (!pat.slice(0, -1).includes("/")) {
    // No slash (other than a trailing one): match basename at any depth.
    // A trailing slash alone matches nothing (directory, non-recursive).
    if (pat.endsWith("/")) return false;
    return matchAttrGlob(pat, path.split("/").pop() ?? path);
  }
  if (pat.endsWith("/")) return false; // directory pattern: no recursion
  return matchAttrGlob(pat, path);
}

function matchAttrGlob(
  pat: string,
  target: string,
  opts: { classes?: boolean; escapes?: boolean } = {},
): boolean {
  // DP wildcard match like compileGlob, plus [...] classes; `*`/`?`/class
  // never cross `/`, `**` crosses, `**/` also matches zero directories.
  type Tok =
    | { k: "lit"; ch: string } | { k: "star" } | { k: "any" }
    | { k: "dirs" } | { k: "q" } | { k: "class"; test: (c: string) => boolean };
  const toks: Tok[] = [];
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") { toks.push({ k: "dirs" }); i += 2; }
        else { toks.push({ k: "any" }); i += 1; }
      } else toks.push({ k: "star" });
    } else if (c === "?") toks.push({ k: "q" });
    else if (c === "\\" && opts.escapes !== false && i + 1 < pat.length)
      toks.push({ k: "lit", ch: pat[++i] });
    else if (c === "[" && opts.classes !== false) {
      let j = i + 1;
      const negated = pat[j] === "!" || pat[j] === "^";
      if (negated) j++;
      if (pat[j] === "]") j++;
      while (j < pat.length && pat[j] !== "]") j++;
      if (j >= pat.length) { toks.push({ k: "lit", ch: c }); continue; }
      const body = pat.slice(i + 1 + (negated ? 1 : 0), j);
      const ranges: Array<[string, string]> = [];
      for (let n = 0; n < body.length; n++) {
        if (body[n + 1] === "-" && n + 2 < body.length) { ranges.push([body[n], body[n + 2]]); n += 2; }
        else ranges.push([body[n], body[n]]);
      }
      toks.push({ k: "class", test: (ch) =>
        ch !== "/" && (ranges.some(([lo, hi]) => ch >= lo && ch <= hi) !== negated) });
      i = j;
    } else toks.push({ k: "lit", ch: c });
  }
  let prev = new Array<boolean>(target.length + 1).fill(false);
  prev[0] = true;
  for (const tok of toks) {
    const cur = new Array<boolean>(target.length + 1).fill(false);
    const prefix = new Array<boolean>(target.length + 1).fill(false);
    for (let j = 0; j <= target.length; j++) prefix[j] = prev[j] || (j > 0 && prefix[j - 1]);
    for (let j = 0; j <= target.length; j++) {
      if (tok.k === "lit") cur[j] = j > 0 && prev[j - 1] && target[j - 1] === tok.ch;
      else if (tok.k === "q") cur[j] = j > 0 && prev[j - 1] && target[j - 1] !== "/";
      else if (tok.k === "class") cur[j] = j > 0 && prev[j - 1] && tok.test(target[j - 1]);
      else if (tok.k === "star") cur[j] = prev[j] || (j > 0 && cur[j - 1] && target[j - 1] !== "/");
      else if (tok.k === "any") cur[j] = prev[j] || (j > 0 && cur[j - 1]);
      else cur[j] = prev[j] || (j > 0 && target[j - 1] === "/" && prefix[j - 1]);
    }
    prev = cur;
  }
  return prev[target.length];
}

/**
 * The `linguist-generated` state for a path: the LAST matching rule in
 * the file wins (git semantics). `undefined` = no rule decides, so the
 * built-in generated heuristic applies.
 */
export function linguistGenerated(
  filename: string,
  rules: GitattributesRule[],
): boolean | undefined {
  let state: boolean | undefined;
  for (const rule of rules)
    if (matchGitattributesPattern(rule.pattern, filename)) state = rule.generated;
  return state;
}

export interface CodeownersRule {
  /** Pattern exactly as written in the file. */
  pattern: string;
  /**
   * Owners as written (`@user`, `@org/team`, or an email). An empty
   * list is meaningful: the line matches but un-owns the path (the
   * documented way to carve an exception out of a broader rule).
   */
  owners: string[];
  /** 1-based line number in the CODEOWNERS file. */
  line: number;
}

export interface CodeownersFile {
  rules: CodeownersRule[];
  /**
   * 1-based lines with invalid syntax (bad owner token, `!` negation).
   * GitHub does not detect a CODEOWNERS file containing any invalid
   * line at all, so when this is non-empty `rules` must not be used:
   * analyzePr reports the file as invalid instead of guessing owners.
   */
  invalidLines: number[];
}

const CODEOWNER_TOKEN =
  /^@[A-Za-z0-9][A-Za-z0-9-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$|^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Parse CODEOWNERS text (GitHub syntax). Blank lines and `#` comment
 * lines are ignored; a `#`-starting token after the pattern starts an
 * inline comment. Each remaining line is a pattern followed by zero or
 * more owners (`@user`, `@org/team`, email); zero owners un-owns.
 * Unsupported, mirroring GitHub: `!` negation (invalid line), `[...]`
 * character ranges and `\#` escaping (both treated literally, so they
 * simply do not do what a gitignore author might expect), paths with
 * spaces (the pattern is the first token, so the rest must be owners),
 * and GitLab `[Section]` headers (parsed as a literal pattern, which
 * matches no normal path). Owner existence/write access is not and
 * cannot be checked here.
 */
export function parseCodeowners(text: string): CodeownersFile {
  const rules: CodeownersRule[] = [];
  const invalidLines: number[] = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = trimmed.split(/\s+/);
    const commentAt = tokens.findIndex((t, idx) => idx > 0 && t.startsWith("#"));
    const parts = commentAt === -1 ? tokens : tokens.slice(0, commentAt);
    const [pattern, ...owners] = parts;
    if (!pattern || pattern.startsWith("!") || pattern === "/" ||
        owners.some((o) => !CODEOWNER_TOKEN.test(o))) {
      invalidLines.push(i + 1);
      continue;
    }
    // Dedupe owners on one line, first spelling wins (case-insensitive,
    // as GitHub logins are).
    const seen = new Set<string>();
    const unique = owners.filter((o) => {
      const key = o.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    rules.push({ pattern, owners: unique, line: i + 1 });
  }
  return { rules, invalidLines };
}

/**
 * CODEOWNERS pattern matching (gitignore-style, GitHub flavour):
 * a pattern with no slash (other than a trailing one) matches a name
 * at any depth; a leading or middle slash anchors it to the repo
 * root; a trailing `/` owns everything under that directory,
 * recursively; a pattern matching a directory owns its contents
 * (`/apps/github` covers `apps/github/src/x.ts`) — except a pattern
 * whose last segment is a bare star ("docs/" + star matches
 * "docs/a.md" but not "docs/sub/a.md", per GitHub's docs; adding a
 * trailing slash to that pattern is the recursive form). Star and
 * question-mark never cross a slash; a double-star as a whole
 * segment matches zero or more directories; a double-star inside a
 * segment behaves like a single star. Brackets and backslash are
 * literal.
 * Matching is case-sensitive.
 */
export function matchCodeownersPattern(pattern: string, filename: string): boolean {
  let path = filename.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (path.startsWith("/")) path = path.slice(1);
  path = path.replace(/\/{2,}/g, "/");
  if (!path) return false;
  const pathSegs = path.split("/");

  let pat = pattern.trim();
  if (!pat || pat.startsWith("!")) return false;
  let dirOnly = pat.length > 1 && pat.endsWith("/");
  if (dirOnly) pat = pat.replace(/\/+$/, "");
  // A trailing "/**" is the recursive-directory form (and its slash
  // anchors the pattern: "docs/**" is root docs, unlike "docs/").
  let anchored = pat.startsWith("/") || pat.includes("/");
  if (pat.endsWith("/**")) {
    dirOnly = true;
    anchored = true;
    pat = pat.slice(0, -3);
    if (pat === "") return true; // "/**" owns the whole repo
  }
  if (pat === "**") return true;
  const segMatch = (segPat: string, seg: string) =>
    matchAttrGlob(segPat, seg, { classes: false, escapes: false });

  if (!anchored) {
    // Single segment: matches a file or directory name at any depth;
    // a directory match owns the contents, a trailing "/" requires
    // the match to be a directory (not the file itself).
    return pathSegs.some(
      (seg, idx) => segMatch(pat, seg) && (!dirOnly || idx < pathSegs.length - 1),
    );
  }
  if (pat.startsWith("/")) pat = pat.slice(1);
  if (!pat) return false;
  const patSegs = pat.split("/");
  if (patSegs.some((s) => s === "")) return false;
  // Reachable counts of consumed path segments after each pattern
  // segment. A pattern may consume a proper prefix of the path (it
  // matched an ancestor directory) or the whole path.
  let reachable = new Set<number>([0]);
  for (const seg of patSegs) {
    const next = new Set<number>();
    for (const j of reachable) {
      if (seg === "**") {
        for (let k = j; k <= pathSegs.length; k++) next.add(k);
      } else if (j < pathSegs.length && segMatch(seg, pathSegs[j])) {
        next.add(j + 1);
      }
    }
    reachable = next;
    if (reachable.size === 0) return false;
  }
  for (const j of reachable) {
    if (j === pathSegs.length && !dirOnly) return true;
    // Ancestor-directory match owns the contents, except "docs/*"
    // (last segment "*"), which GitHub limits to direct files.
    if (j > 0 && j < pathSegs.length &&
        (dirOnly || patSegs[patSegs.length - 1] !== "*")) return true;
  }
  return false;
}

/**
 * Owners for a path: the LAST matching rule decides (owners are not
 * merged across lines). Returns `undefined` when no rule matches, and
 * an empty array when the last matching rule un-owns the path.
 */
export function codeownersFor(
  filename: string,
  rules: CodeownersRule[],
): string[] | undefined {
  let owners: string[] | undefined;
  for (const rule of rules)
    if (matchCodeownersPattern(rule.pattern, filename)) owners = rule.owners;
  return owners === undefined ? undefined : [...owners];
}

/** Strip HTML comments and template boilerplate before measuring a body. */
export function stripTemplate(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!--[\s\S]*$/, " ") // unclosed template comment swallows the rest
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (/^#{1,6}\s/.test(t)) return false; // headings alone are not content
      // Unchecked checkbox lines are untouched template boilerplate, with
      // or without a label ("- [ ] I have tested this"); a checked box is
      // an assertion the author actually made, so it stays.
      if (/^[-*]\s*\[ \]/.test(t)) return false;
      return true;
    })
    .join("\n")
    .trim();
}

const GENERIC_TITLE_WORDS = new Set([
  "update", "updates", "fix", "fixes", "fixed", "change", "changes", "stuff",
  "wip", "misc", "improve", "improvements", "refactor", "cleanup", "tweak",
  "tweaks", "patch", "work", "code", "pr", "test", "testing", "new", "the",
  "a", "an", "and", "for", "to", "of", "some", "various", "minor", "small",
]);

function isVagueTitle(title: string, minLength: number): boolean {
  // Strip a conventional-commit prefix: "fix(parser): x" -> "x".
  const stripped = title.replace(/^\w+(\([^)]*\))?!?:\s*/, "").trim();
  if (/^v?\d+\.\d+\.\d+/.test(stripped)) return false; // release/version bump
  if (/#\d+/.test(stripped)) return false; // "Fix #123" says enough
  // CJK titles carry more meaning per character: "修复空指针" is specific.
  const cjk = (stripped.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  if (cjk >= 4) return false;
  const words = stripped.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length > 0 && words.every((w) => GENERIC_TITLE_WORDS.has(w))) return true;
  return stripped.length < minLength;
}

const KNOWN_BOT_LOGINS = new Set([
  "dependabot", "renovate-bot", "github-actions", "greenkeeper",
  "snyk-bot", "imgbot", "allcontributors", "codecov", "coveralls",
]);
function isBot(pr: PullRequestInput): boolean {
  // Malformed (non-string) login/type from library callers mean "not a
  // known bot", never a crash — same tolerance as title/body/files.
  const rawLogin = pr?.user?.login;
  const login = typeof rawLogin === "string" ? rawLogin.toLowerCase() : "";
  const rawType = pr?.user?.type;
  const type = typeof rawType === "string" ? rawType.toLowerCase() : "";
  // Self-hosted automation often runs under a plain User account (PAT):
  // dependabot/renovate without the [bot] suffix is still a bot PR.
  return type === "bot" || login.endsWith("[bot]") ||
    KNOWN_BOT_LOGINS.has(login);
}

interface NormalizedHistory {
  priorPrs?: number;
  priorMergedPrs?: number;
  firstPr: boolean;
  accountAgeDays?: number;
}

/**
 * Normalize caller-supplied contributor history, or return undefined
 * when nothing usable was supplied (not an object, or none of
 * priorPrs / priorMergedPrs / firstPr present and valid — account age
 * alone cannot say whether this is a first PR). Library callers can
 * pass NaN/negatives/floats: counts are floored and clamped at zero,
 * merged is clamped to prior, and a first PR necessarily has zero
 * merged. Counts win over the `firstPr` flag when both are given.
 * What was not supplied stays undefined: no track record is guessed.
 */
function normalizeContributorHistory(
  raw: ContributorHistory | null | undefined,
): NormalizedHistory | undefined {
  if (!isRecord(raw)) return undefined;
  const count = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined;
  const priorPrs = count(raw.priorPrs);
  let priorMergedPrs = count(raw.priorMergedPrs);
  const accountAgeDays = count(raw.accountAgeDays);
  if (priorPrs === undefined && priorMergedPrs === undefined &&
      typeof raw.firstPr !== "boolean")
    return undefined;
  // A merged PR on record also disproves a stray firstPr flag.
  const firstPr = (priorPrs !== undefined ? priorPrs === 0 : raw.firstPr === true) &&
    !(priorMergedPrs !== undefined && priorMergedPrs > 0);
  if (priorPrs !== undefined && priorMergedPrs !== undefined)
    priorMergedPrs = Math.min(priorMergedPrs, priorPrs);
  if (firstPr) priorMergedPrs = 0;
  return {
    ...(priorPrs !== undefined ? { priorPrs } : {}),
    ...(priorMergedPrs !== undefined ? { priorMergedPrs } : {}),
    firstPr,
    ...(accountAgeDays !== undefined ? { accountAgeDays } : {}),
  };
}

/** Titles/filenames are attacker-controlled text rendered into Markdown. */
function sanitizeInline(text: string, max = 120): string {
  const clean = text.replace(/[`\r\n]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Path normalization for config-glob matching (GitHub paths already use
 * `/`; this covers library/Windows callers): `\` becomes `/`, leading
 * `./` segments are stripped, and repeated `/` collapse. Matching stays
 * case-sensitive, like ignorePaths and git itself, and `..` segments are
 * not resolved — `a/../docs/x` does not match `docs/**`.
 */
function normalizePathForMatch(filename: string): string {
  let p = filename.replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p.replace(/\/{2,}/g, "/");
}

/**
 * Rule specificity, most specific wins: longest literal prefix (before
 * the first wildcard), then most literal characters, then fewest
 * wildcards; exact ties go to the rule declared first. So
 * `packages/core/**` beats `packages/**`, and a `docs/` rule beats a
 * bare Markdown-extension rule for a file under docs/.
 */
function ruleSpecificity(pattern: string): [number, number, number] {
  const firstWildcard = pattern.search(/[*?]/);
  const literalPrefix = firstWildcard === -1 ? pattern.length : firstWildcard;
  let literalChars = 0;
  let wildcards = 0;
  for (const ch of pattern) {
    if (ch === "*" || ch === "?") wildcards++;
    else literalChars++;
  }
  return [literalPrefix, literalChars, -wildcards];
}

/**
 * The old path of a rename, when the input actually describes one.
 * GitHub sets `previous_filename` only for renamed files; a stray value
 * on an added/modified/copied file is not a removal from the old path
 * (a copy leaves the original in place), so it is ignored there. A
 * missing status with a previous path is taken at face value (library
 * callers may omit status). Malformed values (non-string, empty, same
 * as the new path) mean "no rename", never a crash.
 */
function previousFilename(f: PrFile): string | undefined {
  if (f.status !== undefined && f.status !== "renamed") return undefined;
  const prev = f.previous_filename;
  return typeof prev === "string" && prev !== "" && prev !== f.filename
    ? prev
    : undefined;
}

function listFiles(files: PrFile[], max = 5): string {
  const names = files.slice(0, max).map((f) => {
    const prev = previousFilename(f);
    return prev
      ? `\`${sanitizeInline(prev)} → ${sanitizeInline(f.filename)}\``
      : `\`${sanitizeInline(f.filename)}\``;
  });
  const extra = files.length > max ? ` and ${files.length - max} more` : "";
  return names.join(", ") + extra;
}

export function analyzePr(pr: PullRequestInput, configInput?: unknown): Analysis {
  // A null/non-object PR from a library caller is an empty PR, not a
  // crash (title/body/files below already tolerate malformed values).
  if (!pr || typeof pr !== "object") pr = {} as PullRequestInput;
  const cfg = resolveConfig(configInput);
  const disabled = new Set(cfg.disableSignals);
  const title = typeof pr?.title === "string" ? pr.title : "";
  const rawBody = typeof pr?.body === "string" ? pr.body : "";
  // Tolerate malformed entries from non-CLI callers instead of crashing.
  const allFiles = (Array.isArray(pr?.files) ? pr.files : []).filter(
    (f) => f && typeof f.filename === "string" && f.filename !== "",
  );
  // Library callers can pass NaN/Infinity/negatives (the CLI validates):
  // clamp to finite non-negative so stats never serialise as null and
  // ratios never become NaN.
  const num = (v: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);
  const lines = (f: PrFile) => num(f.additions) + num(f.deletions);
  const ignoreMatchers = cfg.ignorePaths.map(compileGlob);
  const ignoredSet = new Set(allFiles.filter((f) =>
    ignoreMatchers.some((m) => m(normalizePathForMatch(f.filename)))));
  const ignored = [...ignoredSet];
  const visible = allFiles.filter((f) => !ignoredSet.has(f));
  const attrRules = typeof pr?.gitattributes === "string"
    ? parseGitattributes(pr.gitattributes) : [];
  // linguist-generated (base branch) decides when present; an explicit
  // -linguist-generated overrides the heuristic, !…/no rule falls back.
  const isGenPath = (p: string) => linguistGenerated(p, attrRules) ?? GENERATED.test(p);
  const isGen = (f: PrFile) => isGenPath(f.filename);
  const generated = visible.filter(isGen);
  // A pure rename (moved, zero lines changed) is not review volume: a
  // 60-file directory move must not read as a huge untested diff. Renames
  // with edits still count; CI/binary checks below still see every file.
  const isPureRename = (f: PrFile) => f.status === "renamed" && lines(f) === 0;
  const renamed = visible.filter(isPureRename);
  const counted = visible.filter((f) => !isGen(f) && !isPureRename(f));

  const additions = counted.reduce((s, f) => s + num(f.additions), 0);
  const deletions = counted.reduce((s, f) => s + num(f.deletions), 0);
  const categories: Record<string, number> = {};
  const categoryOf = new Map<PrFile, FileCategory>();
  for (const f of counted) {
    const cat = categorize(f.filename);
    categoryOf.set(f, cat);
    categories[cat] = (categories[cat] ?? 0) + 1;
  }

  // Per-path buckets. Precedence is deliberate: ignorePaths removes a
  // file entirely, generated (incl. linguist-generated) and pure renames
  // are excluded from counted stats, and only then does a counted file
  // join a bucket — the most specific matching rule, else the default
  // bucket judged by the global config. With no rules configured there
  // is exactly one (default) bucket holding every counted file, which
  // is the pre-existing global behaviour.
  const hasPathRules = cfg.pathThresholds.length > 0;
  // Deleting code does not need new tests; only surviving/added code does.
  // Binary/asset/data files (screenshot, icon, CSV) are not code that
  // needs tests; counting them made asset-only PRs warn spuriously.
  const ASSET_EXT = /\.(svg|csv|tsv)$/i;
  const isLiveCode = (f: PrFile) =>
    categoryOf.get(f) === "code" && f.status !== "removed" &&
    !isBinaryFile(f.filename) && !ASSET_EXT.test(f.filename);
  interface Bucket {
    pattern: string | null;
    thresholds: SizeThresholds;
    requireTests: boolean;
    files: PrFile[];
    additions: number;
    deletions: number;
    liveCode: number;
  }
  const buckets: Bucket[] = cfg.pathThresholds.map((rule) => ({
    pattern: rule.pattern,
    thresholds: rule.thresholds,
    requireTests: rule.requireTests,
    files: [], additions: 0, deletions: 0, liveCode: 0,
  }));
  const defaultBucket: Bucket = {
    pattern: null,
    thresholds: {
      large: cfg.thresholds.large,
      huge: cfg.thresholds.huge,
      heavyDeletions: cfg.thresholds.heavyDeletions,
    },
    requireTests: cfg.requireTests,
    files: [], additions: 0, deletions: 0, liveCode: 0,
  };
  buckets.push(defaultBucket);
  const compiledRules = cfg.pathThresholds.map((rule, index) => ({
    index,
    match: compileGlob(rule.pattern),
    specificity: ruleSpecificity(rule.pattern),
  }));
  for (const f of counted) {
    let bucket = defaultBucket;
    if (hasPathRules) {
      const path = normalizePathForMatch(f.filename);
      let best: (typeof compiledRules)[number] | undefined;
      for (const rule of compiledRules) {
        if (!rule.match(path)) continue;
        if (!best) { best = rule; continue; }
        // Most specific wins; declaration order breaks exact ties
        // because a later rule must be strictly more specific to win.
        const [a, b] = [rule.specificity, best.specificity];
        if (a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2]))))
          best = rule;
      }
      if (best) bucket = buckets[best.index];
    }
    bucket.files.push(f);
    bucket.additions += num(f.additions);
    bucket.deletions += num(f.deletions);
    if (isLiveCode(f)) bucket.liveCode++;
  }
  const bucketLabel = (b: Bucket) =>
    b.pattern === null
      ? "default rules (no per-path rule matched)"
      : `per-path rule \`${sanitizeInline(b.pattern)}\``;

  const signals: Signal[] = [];
  const push = (s: Signal) => {
    if (!disabled.has(s.id)) signals.push(s);
  };
  const association = typeof pr.author_association === "string"
    ? pr.author_association.toUpperCase() : "";
  const newcomer = cfg.newcomerFriendly && !isBot(pr) &&
    (association === "FIRST_TIME_CONTRIBUTOR" || association === "FIRST_TIMER" ||
     association === "NONE");

  if (typeof pr.changed_files === "number" && Number.isFinite(pr.changed_files) && pr.changed_files > allFiles.length)
    push({
      id: "files-truncated",
      severity: "warn",
      title: "File list may be truncated",
      detail: `PR reports ${pr.changed_files} changed files but only ${allFiles.length} were listed (GitHub caps the files API at 3,000). Size signals below are a lower bound.`,
    });

  // Size is judged per bucket: any bucket over its huge threshold
  // alerts, else any over its large threshold warns. Without per-path
  // rules the single default bucket reproduces the global check (and
  // its exact wording) unchanged.
  const sizeOffenders: Array<{ bucket: Bucket; tier: "large" | "huge" }> = [];
  for (const b of buckets) {
    const bucketLines = b.additions + b.deletions;
    if (b.files.length > b.thresholds.huge.files || bucketLines > b.thresholds.huge.lines)
      sizeOffenders.push({ bucket: b, tier: "huge" });
    else if (b.files.length > b.thresholds.large.files || bucketLines > b.thresholds.large.lines)
      sizeOffenders.push({ bucket: b, tier: "large" });
  }
  if (sizeOffenders.length > 0) {
    const alert = sizeOffenders.some((o) => o.tier === "huge");
    const detail = hasPathRules
      ? sizeOffenders.map(({ bucket: b, tier }) => {
          const t = b.thresholds[tier];
          return `${bucketLabel(b)}: ${b.files.length} counted file(s), ` +
            `+${b.additions}/-${b.deletions} lines (${tier} threshold: ` +
            `>${t.files} files or >${t.lines} lines)`;
        }).join("; ") +
        `. Generated/lock/ignored files excluded; buckets under their own ` +
        `thresholds are not listed.${alert ? " Consider asking for a split." : ""}`
      : `${counted.length} counted files, +${additions}/-${deletions} lines ` +
        `(threshold: >${sizeOffenders[0].bucket.thresholds[sizeOffenders[0].tier].files} files or ` +
        `>${sizeOffenders[0].bucket.thresholds[sizeOffenders[0].tier].lines} lines; ` +
        `generated/lock/ignored files excluded).${alert ? " Consider asking for a split." : ""}`;
    push({
      id: alert ? "huge-diff" : "large-diff",
      severity: alert ? "alert" : "warn",
      title: alert ? "Very large diff" : "Large diff",
      detail,
    });
  }

  // Contributor history (opt-in). Context only, never a verdict on the
  // author: `first-pr` is info, and the large-diff combination is info
  // too, so history alone never raises severity or attention — the
  // size signal above carries the severity and applies to everyone
  // equally. Bots and insiders (OWNER/MEMBER/COLLABORATOR) are exempt:
  // a maintainer's or Dependabot's first PR here is not a newcomer to
  // welcome. Enabled with no usable data warns (human external PRs
  // only, so bot PRs do not nag about a check that cannot apply).
  let contributorHistoryStats: ContributorHistoryStats | undefined;
  if (cfg.contributorHistory.enabled) {
    const history = normalizeContributorHistory(pr.contributorHistory);
    const insider = association === "OWNER" || association === "MEMBER" ||
      association === "COLLABORATOR";
    const exempt = isBot(pr) || insider;
    if (!history) {
      contributorHistoryStats = { missing: true };
      if (!exempt)
        push({
          id: "contributor-history-unavailable",
          severity: "warn",
          title: "Contributor-history check could not run",
          detail: "contributorHistory.enabled is true in the base-branch config, but no " +
            "contributor-history data was supplied with this PR, so first-PR / " +
            "prior-merged context was not checked. In the GitHub Action, also set the " +
            "contributor-history input to true so history is fetched; for CLI/library " +
            "input, add a contributorHistory object to the PR JSON. This is not a pass.",
        });
    } else {
      contributorHistoryStats = { ...history };
      if (!exempt && history.firstPr)
        push({
          id: "first-pr",
          severity: "info",
          title: "First PR from this author in this repository",
          detail: "Contributor history (opt-in) shows no prior PRs by this author here" +
            (history.accountAgeDays !== undefined
              ? `; their GitHub account is ${history.accountAgeDays} day(s) old`
              : "") +
            ". Context only — being new is not a negative signal, and every other " +
            "signal is judged the same as for anyone. A pointer to the contributing " +
            "guide and test setup usually beats process warnings here.",
        });
      if (!exempt && history.priorMergedPrs === 0 && sizeOffenders.length > 0) {
        const who = history.firstPr
          ? "This is the author's first PR here"
          : history.priorPrs !== undefined
            ? `The author has ${history.priorPrs} prior PR(s) here, none merged`
            : "The author has no merged PRs here before this one";
        push({
          id: "first-pr-large-diff",
          severity: "info",
          title: "Large diff, no merged-PR history here",
          detail: `${who}, and this diff is already over the large-diff bar ` +
            `(${counted.length} counted file(s), +${additions}/-${deletions} lines` +
            (hasPathRules
              ? "; per-path thresholds applied"
              : `; threshold: >${cfg.thresholds.large.files} files or ` +
                `>${cfg.thresholds.large.lines} lines`) +
            "). Info only: the size signal applies to everyone equally — history " +
            "changes the suggested response (offer to help split it, guide rather " +
            "than just request changes), not the bar. Being new is not itself a " +
            "negative signal.",
        });
      }
    }
  }

  // Repo constraints. Deliberately judged on `visible` (every file
  // except ignorePaths), not `counted`: a forbidden path is forbidden
  // whether the change is generated, a pure rename into or out of it,
  // or a deletion, and owner review applies to those too. Risk/policy
  // signals: newcomer-friendly softening and the bot exemption do not
  // apply. A file matching several patterns in one list is reported
  // under the first matching pattern; lists overlap freely (a file can
  // be forbidden, sensitive, and owned at once, and each signal says
  // its own piece).
  const rc = cfg.repoConstraints;
  const hasRepoConstraints =
    rc.forbiddenPaths.length > 0 || rc.sensitivePaths.length > 0 || rc.codeowners;
  let repoConstraintStats: RepoConstraintStats | undefined;
  if (hasRepoConstraints) {
    const groupByPattern = (patterns: string[]): Array<{ pattern: string; files: PrFile[] }> => {
      const matchers = patterns.map(compileGlob);
      const groups = patterns.map((pattern) => ({ pattern, files: [] as PrFile[] }));
      for (const file of visible) {
        // Both ends of a rename: moving a file OUT of a forbidden or
        // sensitive path touches that path just as deleting it would,
        // and must not escape the check by landing somewhere clean.
        // A file hitting several patterns is reported once, under the
        // first pattern matching either end.
        const prev = previousFilename(file);
        const paths = prev
          ? [normalizePathForMatch(file.filename), normalizePathForMatch(prev)]
          : [normalizePathForMatch(file.filename)];
        const idx = matchers.findIndex((m) => paths.some((p) => m(p)));
        if (idx !== -1) groups[idx].files.push(file);
      }
      return groups.filter((g) => g.files.length > 0);
    };
    const describeGroups = (groups: Array<{ pattern: string; files: PrFile[] }>) =>
      groups.map((g) => `\`${sanitizeInline(g.pattern)}\`: ${listFiles(g.files)}`).join("; ");

    const forbiddenGroups = groupByPattern(rc.forbiddenPaths);
    const forbiddenCount = forbiddenGroups.reduce((s, g) => s + g.files.length, 0);
    if (forbiddenCount > 0)
      push({
        id: "forbidden-paths",
        severity: "alert",
        title: "Forbidden paths touched",
        detail: `${forbiddenCount} file(s) match forbidden path(s) from the base-branch ` +
          `config (repoConstraints.forbiddenPaths) — ${describeGroups(forbiddenGroups)}. ` +
          `These paths are declared off-limits (generated and deleted files count too, ` +
          `and a rename is judged on both its old and new path); confirming this change ` +
          `is intended and by someone allowed to make it.`,
      });

    const sensitiveGroups = groupByPattern(rc.sensitivePaths);
    const sensitiveCount = sensitiveGroups.reduce((s, g) => s + g.files.length, 0);
    if (sensitiveCount > 0)
      push({
        id: "sensitive-paths",
        severity: "warn",
        title: "Sensitive paths touched",
        detail: `${sensitiveCount} file(s) match sensitive path(s) from the base-branch ` +
          `config (repoConstraints.sensitivePaths) — ${describeGroups(sensitiveGroups)}. ` +
          `Make sure the designated reviewers for these paths look at this; ` +
          `signal-gate does not check whether that review has happened.`,
      });

    repoConstraintStats = { forbiddenFiles: forbiddenCount, sensitiveFiles: sensitiveCount };

    if (rc.codeowners) {
      repoConstraintStats.codeownersFiles = 0;
      repoConstraintStats.codeownersOwners = [];
      repoConstraintStats.codeownersMissing = false;
      repoConstraintStats.codeownersInvalidLines = [];
      if (typeof pr.codeowners !== "string") {
        repoConstraintStats.codeownersMissing = true;
        push({
          id: "codeowners-review",
          severity: "warn",
          title: "CODEOWNERS check could not run",
          detail: "repoConstraints.codeowners is enabled in the base-branch config, but no " +
            "CODEOWNERS file was supplied/found on the base branch (.github/CODEOWNERS, " +
            "CODEOWNERS, or docs/CODEOWNERS), so owner review was not checked. Add the " +
            "file or turn the check off — this is not a pass.",
        });
      } else {
        const parsed = parseCodeowners(pr.codeowners);
        if (parsed.invalidLines.length > 0) {
          repoConstraintStats.codeownersInvalidLines = parsed.invalidLines;
          const shown = parsed.invalidLines.slice(0, 10).join(", ");
          const extra = parsed.invalidLines.length > 10
            ? ` and ${parsed.invalidLines.length - 10} more` : "";
          push({
            id: "codeowners-review",
            severity: "warn",
            title: "CODEOWNERS file is invalid",
            detail: `CODEOWNERS (base branch) has invalid syntax on line(s) ${shown}${extra} ` +
              `(bad owner token or "!" negation). GitHub does not detect a CODEOWNERS file ` +
              `with any invalid line, so no owners were requested from it and owner review ` +
              `was not checked here either.`,
          });
        } else {
          const byOwners = new Map<string, { owners: string[]; files: PrFile[] }>();
          const ownedFiles = new Set<PrFile>();
          for (const file of visible) {
            // Both ends of a rename: the old path's owners lose a file
            // and the new path's owners gain one, so both should
            // review — moving a file out of an owned directory must
            // not shed its owners. An un-owned end (bare pattern or
            // no rule) contributes nobody. The file itself is counted
            // once in the stats however many owner groups list it.
            const prev = previousFilename(file);
            const ends = prev ? [prev, file.filename] : [file.filename];
            const seenKeys = new Set<string>();
            for (const path of ends) {
              const owners = codeownersFor(path, parsed.rules);
              if (!owners || owners.length === 0) continue;
              const key = owners.join("\0");
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              const group = byOwners.get(key) ?? { owners, files: [] };
              group.files.push(file);
              byOwners.set(key, group);
              ownedFiles.add(file);
            }
          }
          const groups = [...byOwners.values()];
          const ownedCount = ownedFiles.size;
          repoConstraintStats.codeownersFiles = ownedCount;
          const seenOwners = new Set<string>();
          for (const g of groups)
            for (const owner of g.owners)
              if (!seenOwners.has(owner.toLowerCase())) {
                seenOwners.add(owner.toLowerCase());
                repoConstraintStats.codeownersOwners.push(owner);
              }
          if (ownedCount > 0) {
            const shown = groups.slice(0, 5).map((g) =>
              `${g.owners.map((o) => `\`${sanitizeInline(o)}\``).join(", ")}: ${listFiles(g.files)}`,
            ).join("; ");
            const extra = groups.length > 5
              ? `; and ${groups.length - 5} more owner group(s)` : "";
            push({
              id: "codeowners-review",
              severity: "info",
              title: "Owner review needed (CODEOWNERS)",
              detail: `${ownedCount} file(s) are owned per CODEOWNERS (base branch, last ` +
                `matching rule wins) — ${shown}${extra}. These owners should review the ` +
                `paths listed; signal-gate does not check whether that review has happened, ` +
                `or whether the owners exist or have write access.`,
            });
          }
        }
      }
    }
  }

  // A deleted test file is not a touched test: it must not satisfy
  // code-without-tests or count as verification. Only surviving test
  // files do. (categories.test still counts every counted test file;
  // stats stay descriptive.)
  const testFiles = counted.filter((f) => categoryOf.get(f) === "test");
  const survivingTestCount = testFiles.filter((f) => f.status !== "removed").length;

  // Tests removed/gutted. Deleting or emptying the tests that cover a
  // change is how a failing change gets made to look green — by a
  // hurried human or an agent optimising for a passing check — and it
  // used to read as "tests touched", i.e. as evidence FOR the PR.
  // Judged on net test lines so legitimate shapes stay quiet: moving
  // tests (delete + re-add), migrating frameworks, and replacing
  // obsolete tests offset their own deletions with additions, and
  // only a net loss at/above the threshold fires. Fixture/testdata/
  // mock data is excluded: golden-data churn is routine when behaviour
  // changes, and snapshots are already generated-excluded. A "gutted"
  // file survives in name only (additions at most a quarter of
  // deletions); the threshold applies to the aggregate net loss, not
  // per file, so gutting spread across many files aggregates exactly
  // like deleting many small test files does — 6 x -25 loses the same
  // coverage as one -150 file and must not read as "tests touched".
  // Warn when surviving code changed alongside (the make-CI-green
  // shape); info when no live code changed (feature removal deletes
  // its tests too).
  const trMinLines = cfg.thresholds.testsRemoved.minLines;
  const realTestFiles = testFiles.filter((f) => !FIXTURE_DIR.test(f.filename));
  const removedTests = realTestFiles.filter((f) => f.status === "removed");
  const guttedTests = realTestFiles.filter((f) =>
    f.status !== "removed" && f.status !== "added" &&
    num(f.deletions) > num(f.additions) &&
    num(f.additions) * 4 <= num(f.deletions));
  // A test file renamed OUT of the test path (test/parser.test.ts ->
  // src/parser.check.ts) leaves the counted test files entirely, so
  // judging only the new path let the rename spelling of a test
  // deletion escape: delete + re-add as a non-test file warned, while
  // rename + gut in the move read as low attention (a token surviving
  // test even suppressed code-without-tests). An edited rename reports
  // its deletions, so the line threshold can honestly apply to them,
  // exactly as deleting the test file would; the additions land in a
  // non-test file, so they do not offset the loss. A pure rename
  // reports no deletions and stays quiet — the file's size is unknown,
  // so no line threshold can be applied to it. Judged on `visible`
  // (ignorePaths still wins) and on the old path being a real test,
  // fixture/testdata and generated/snapshot old paths excluded as
  // above; a rename that stays a real
  // test file is already in realTestFiles and judged there, never
  // counted twice.
  const realTestSet = new Set(realTestFiles);
  const renamedOutTests = visible.filter((f) => {
    if (realTestSet.has(f) || num(f.deletions) === 0) return false;
    const prev = previousFilename(f);
    return prev !== undefined && categorize(prev) === "test" &&
      !FIXTURE_DIR.test(prev) && !isGenPath(prev);
  });
  const testLossLines =
    [...removedTests, ...guttedTests, ...renamedOutTests]
      .reduce((s, f) => s + num(f.deletions), 0);
  const testGainLines = realTestFiles
    .filter((f) => f.status !== "removed")
    .reduce((s, f) => s + num(f.additions), 0);
  const netTestLoss = testLossLines - testGainLines;
  const liveCodeFiles = buckets.reduce((s, b) => s + b.liveCode, 0);
  const testsRemovedFires =
    (removedTests.length > 0 || guttedTests.length > 0 ||
     renamedOutTests.length > 0) && netTestLoss >= trMinLines;
  const testsRemovedSeverity: SignalSeverity =
    liveCodeFiles > 0 && !newcomer ? "warn" : "info";
  if (testsRemovedFires) {
    const parts: string[] = [];
    if (removedTests.length > 0)
      parts.push(
        `${removedTests.length} test file(s) deleted ` +
        `(-${removedTests.reduce((s, f) => s + num(f.deletions), 0)} lines): ` +
        listFiles(removedTests));
    if (guttedTests.length > 0)
      parts.push(
        `${guttedTests.length} test file(s) gutted or shrunk ` +
        `(+${guttedTests.reduce((s, f) => s + num(f.additions), 0)}/` +
        `-${guttedTests.reduce((s, f) => s + num(f.deletions), 0)} lines): ` +
        listFiles(guttedTests));
    if (renamedOutTests.length > 0)
      parts.push(
        `${renamedOutTests.length} test file(s) renamed out of the test path ` +
        `(-${renamedOutTests.reduce((s, f) => s + num(f.deletions), 0)} test lines): ` +
        listFiles(renamedOutTests));
    push({
      id: "tests-removed",
      severity: testsRemovedSeverity,
      title: "Tests deleted or gutted",
      detail: `${parts.join("; ")}. Net test change is -${netTestLoss} lines after ` +
        `offsetting ${testGainLines} added test line(s) (threshold: net loss ` +
        `>=${trMinLines}; fixture/testdata churn excluded). ` +
        (liveCodeFiles > 0
          ? "Surviving code changed in the same PR — confirming coverage was not " +
            "dropped to make a failing check pass, and that whatever these tests " +
            "covered is either gone or covered elsewhere."
          : "No surviving code changed, so this is often a feature removal taking " +
            "its tests with it — confirming nothing still needs this coverage.") +
        (newcomer && liveCodeFiles > 0
          ? " First-time contributor: pointing at how to update tests beats a warning here."
          : ""),
    });
  }
  // The warn form subsumes code-without-tests (same fact, stated more
  // precisely); do not double-warn. If tests-removed is disabled, the
  // plainer signal still fires.
  const testsRemovedSubsumes =
    testsRemovedFires && testsRemovedSeverity === "warn" && !disabled.has("tests-removed");

  // Which buckets' surviving code requires tests is per-path; where the
  // tests live is not: any surviving counted test file in the PR
  // satisfies every bucket (monorepo tests often sit outside the
  // package they cover, and demanding same-bucket tests would
  // false-positive on that).
  const requiringTests = buckets.filter((b) => b.requireTests && b.liveCode > 0);
  if (requiringTests.length > 0 && survivingTestCount === 0 && !testsRemovedSubsumes)
    push({
      id: "code-without-tests",
      severity: newcomer ? "info" : "warn",
      title: "Code changed, no tests touched",
      detail: (hasPathRules
        ? `Code changed under ${requiringTests
            .map((b) => `${bucketLabel(b)} (${b.liveCode} code file(s))`).join(", ")} ` +
          `and no test file was added or updated anywhere in the PR.`
        : `${requiringTests[0].liveCode} code file(s) changed and no test file was added or updated.`) +
        (newcomer ? " First-time contributor: pointing at the test setup beats a warning here." : ""),
    });

  // All-tests PRs are a quick review — unless the tests are being
  // deleted, which tests-removed already states (not "quick review").
  if (counted.length > 0 && testFiles.length === counted.length &&
      !(testsRemovedFires && !disabled.has("tests-removed")))
    push({
      id: "tests-only",
      severity: "info",
      title: "Tests only",
      detail: `All ${counted.length} counted file(s) are tests/fixtures. Usually a quick review — just confirming no production change was intended.`,
    });

  // Both ends of a rename: renaming a workflow out of its CI path
  // (ci.yml -> ci.yml.disabled) disables it exactly like deleting it,
  // and previously produced no signal at all.
  const ciFiles = visible.filter((f) => {
    const prev = previousFilename(f);
    return isCiFile(f.filename) || (prev !== undefined && isCiFile(prev));
  });
  if (ciFiles.length > 0) {
    const renamedAway = ciFiles.some((f) => {
      const prev = previousFilename(f);
      return prev !== undefined && isCiFile(prev) && !isCiFile(f.filename);
    });
    push({
      id: "ci-workflow-changed",
      severity: "warn",
      title: "CI/workflow files changed",
      detail: `${ciFiles.length} CI file(s) changed: ${listFiles(ciFiles)}. Workflow changes can alter what runs on every PR — worth a deliberate look.` +
        (renamedAway
          ? " A workflow renamed out of its CI path stops running, just as if it were deleted."
          : ""),
    });
  }

  // Both ends of a rename: binary content does not become reviewable
  // by changing its extension (helper.exe -> helper.dat used to read
  // as a clean pure rename with no signal at all).
  const binaryFiles = visible.filter((f) => {
    const prev = previousFilename(f);
    return isBinaryFile(f.filename) || (prev !== undefined && isBinaryFile(prev));
  });
  if (binaryFiles.length > 0) {
    // An executable under test/fixtures is test data (still listed, info);
    // one shipped outside tests is what deserves the warning. Judged
    // per end, so a fixture executable renamed out stays info while a
    // shipped executable renamed into the fixtures still warns, exactly
    // as deleting it would.
    const executable = binaryFiles.some((f) => {
      const prev = previousFilename(f);
      return [f.filename, ...(prev ? [prev] : [])].some(
        (p) => EXECUTABLE_EXT.test(p) && categorize(p) !== "test",
      );
    });
    const renamedToNonBinary = binaryFiles.some((f) => {
      const prev = previousFilename(f);
      return prev !== undefined && isBinaryFile(prev) && !isBinaryFile(f.filename);
    });
    push({
      id: "binary-files",
      severity: executable ? "warn" : "info",
      title: executable ? "Executable/archive binary files changed" : "Binary files changed",
      detail: `${binaryFiles.length} binary file(s): ${listFiles(binaryFiles)}. Binaries cannot be reviewed line-by-line${executable ? "; executables/archives deserve extra scrutiny" : " (screenshots/fixtures are often fine)"}.` +
        (renamedToNonBinary
          ? " A binary file renamed to a non-binary extension is still binary content."
          : ""),
    });
  }

  const bot = isBot(pr);
  // Dependency manifests are a path-identity signal like CI: a pure
  // rename into or out of a manifest path (package.json ->
  // package.json.bak, or an unreviewed file renamed into place) is a
  // manifest change even though it carries no line changes, so pure
  // renames are included here. Generated-ness is judged per end: a
  // manifest renamed onto a generated path (Gemfile -> Gemfile.lock,
  // package.json -> vendor/package.json) still removes the manifest,
  // exactly as deleting it would, while a manifest that is itself
  // generated at both ends (vendored, or linguist-generated in base)
  // stays excluded.
  const isDepsEnd = (p: string) => categorize(p) === "deps" && !isGenPath(p);
  const depsFiles = visible.filter((f) => {
    if (isDepsEnd(f.filename)) return true;
    const prev = previousFilename(f);
    return prev !== undefined && isDepsEnd(prev);
  });
  if (!bot && depsFiles.length > 0)
    push({
      id: "deps-changed",
      severity: "info",
      title: "Dependency manifest changed",
      detail: `${depsFiles.length} manifest(s) changed: ${listFiles(depsFiles)}. New/renamed dependencies are a supply-chain surface (typosquats, install scripts, source overrides) — worth confirming each addition is intended. Routine bot bumps are exempt.`,
    });

  const generatedLines = generated.reduce((s, f) => s + lines(f), 0);
  const totalLines = visible.reduce((s, f) => s + lines(f), 0);
  const ghT = cfg.thresholds.generatedHeavy;
  if (generatedLines >= ghT.minLines && totalLines > 0 && generatedLines / totalLines >= ghT.minShare)
    push({
      id: "generated-heavy",
      severity: "info",
      title: "Mostly generated/lockfile churn",
      detail: `${generatedLines} of ${totalLines} changed lines (${Math.round((generatedLines / totalLines) * 100)}%) are generated/lock/snapshot files (threshold: >=${ghT.minLines} lines and >=${Math.round(ghT.minShare * 100)}%), excluded from the size signals above.`,
    });

  const deletionOffenders = buckets.filter((b) => {
    const t = b.thresholds.heavyDeletions;
    return b.deletions >= t.minDeletions && b.deletions >= t.ratio * Math.max(b.additions, 1);
  });
  if (deletionOffenders.length > 0)
    push({
      id: "heavy-deletions",
      severity: "info",
      title: "Deletions far exceed additions",
      detail: (hasPathRules
        ? deletionOffenders.map((b) => {
            const t = b.thresholds.heavyDeletions;
            return `${bucketLabel(b)}: +${b.additions}/-${b.deletions} counted lines ` +
              `(threshold: >=${t.minDeletions} deletions and >=${t.ratio}x additions)`;
          }).join("; ") + ". "
        : `+${additions}/-${deletions} counted lines (threshold: ` +
          `>=${deletionOffenders[0].thresholds.heavyDeletions.minDeletions} deletions and ` +
          `>=${deletionOffenders[0].thresholds.heavyDeletions.ratio}x additions). `) +
        "Often healthy dead-code removal or a revert — confirming nothing still depends on what was removed.",
    });

  const body = stripTemplate(rawBody);
  if (!bot && !newcomer && isVagueTitle(title, cfg.minTitleLength))
    push({
      id: "vague-title",
      severity: "info",
      title: "Vague or very short title",
      detail: `Title \`${sanitizeInline(title)}\` does not say what changed. A specific title helps triage and changelogs.`,
    });

  const docsOnly = counted.length > 0 && counted.every((f) => categoryOf.get(f) === "docs");
  const ciOnly = counted.length > 0 && counted.every((f) => isCiFile(f.filename));
  // Issue references live in titles too (Django: "Refs #33718 -- ..."),
  // and in trailers / external trackers, not only in the body.
  // A bare keyword is not a reference: "this fixes the bug" links nothing.
  // The keyword must be followed by an actual target (#123, a URL, or
  // owner/repo#123); GH-123 is a GitHub autolink reference.
  const ISSUE_REF =
    /#\d+|\bGH-\d+\b|https?:\/\/\S+\/(issues|pull)\/\d+|\b(fixes|closes|resolves|refs?|backport-of)\b\s*:?\s*(#\d+|https?:\/\/\S+|[\w.-]+\/[\w.-]+#\d+)|https?:\/\/\S*(jira|linear\.app|bugzilla|trac)\S*/i;
  const hasIssueRef = ISSUE_REF.test(title) || ISSUE_REF.test(body);

  // Nothing counted (lockfile/generated/pure-rename only): there is no
  // reviewable change to describe, so body nagging is pure noise.
  const nothingCounted = counted.length === 0 && visible.length > 0;
  // Revert/merge/release PRs are machine-shaped: GitHub generates the
  // title (and often an empty/template body), so description nagging is
  // noise. Risk signals (size, CI, binary) still apply.
  const maintenanceTitle =
    /^(revert|merge)\b/i.test(title.trim()) ||
    /^\w+(\([^)]*\))?!?:\s*v?\d+\.\d+\.\d+/.test(title.trim());
  // CJK carries roughly a word per character; counting raw characters
  // penalises a complete Chinese description for being concise.
  const cjkChars = (body.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const effectiveBodyLength = body.length + cjkChars;
  if (!bot && !nothingCounted && !maintenanceTitle) {
    if (effectiveBodyLength < cfg.minBodyLength) {
      // A refs-only body ("refs #24341") plus a specific title is thin but
      // not information-free: info, not warn (vitejs/vite#24383). Docs-only
      // is the same shape: the diff and title carry the context, so a
      // two-line link fix with no body is not medium attention
      // (BurntSushi/ripgrep#3219); size signals still judge big docs PRs.
      const linked = hasIssueRef && !isVagueTitle(title, cfg.minTitleLength);
      push({
        id: "empty-description",
        severity: linked || newcomer || docsOnly ? "info" : "warn",
        title: linked ? "Very short PR description" : "Missing PR description",
        detail: `Description is ${body.length} character(s)${cjkChars ? ` (${effectiveBodyLength} effective; CJK characters count double)` : ""} after stripping template boilerplate (minimum ${cfg.minBodyLength})${linked ? ", but the title/body links an issue and the title is specific" : newcomer ? "; first-time contributor — a friendly pointer to the PR template beats a warning" : docsOnly ? "; docs-only change — the diff and title carry the context" : "; reviewers cannot tell what or why"}.`,
      });
    } else if (!docsOnly && !ciOnly) {
      // Verification: surviving touched tests are evidence (CI runs
      // them); deleted tests are not. A bare "screenshot" claim is not
      // evidence either — require actual image markup.
      const verified =
        survivingTestCount > 0 ||
        // Word boundaries: "latest", "contest" and "unchecked" are not
        // verification notes.
        /\b(tests?|tested|testing|verif\w*|repro\w*|checked|passing|passes)\b|验证|测试/i.test(body) ||
        /!\[[^\]]*\]\(|user-attachments\//i.test(body);
      // Deterministic presence check only: signal-gate notes whether a
      // verification note exists; it never judges (LLM or otherwise)
      // whether the claim in it is true.
      if (!verified && !newcomer)
        push({
          id: "no-verification",
          severity: "info",
          title: "No verification note",
          detail: "Description does not mention how the change was tested or verified, and no test file was touched. (Presence check only — signal-gate does not judge whether a verification claim is true.)",
        });
      if (!hasIssueRef && !newcomer)
        push({
          id: "no-linked-issue",
          severity: "info",
          title: "No linked issue",
          detail: "No issue reference found in the title or description.",
        });
    }
  }

  if (docsOnly && /\bfix(es|ed)?\b|修复/i.test(title))
    push({
      id: "docs-only-fix",
      severity: "info",
      title: "Docs-only change titled as a fix",
      detail: "Only documentation changed. That can be a legitimate fix — just confirming intent.",
    });

  const alerts = signals.filter((s) => s.severity === "alert").length;
  const warns = signals.filter((s) => s.severity === "warn").length;
  const attention = alerts > 0 || warns >= 2 ? "high" : warns === 1 ? "medium" : "low";
  return {
    signals,
    attention,
    stats: {
      files: allFiles.length,
      countedFiles: counted.length,
      ignoredFiles: ignored.length,
      generatedFiles: generated.length,
      renamedFiles: renamed.length,
      binaryFiles: binaryFiles.length,
      newcomer,
      additions,
      deletions,
      categories,
      ...(hasPathRules
        ? {
            pathRules: buckets.map((b) => ({
              pattern: b.pattern,
              countedFiles: b.files.length,
              additions: b.additions,
              deletions: b.deletions,
              requireTests: b.requireTests,
              thresholds: structuredClone(b.thresholds),
            })),
          }
        : {}),
      ...(repoConstraintStats ? { repoConstraints: repoConstraintStats } : {}),
      ...(contributorHistoryStats
        ? { contributorHistory: contributorHistoryStats }
        : {}),
    },
  };
}

const ICON: Record<SignalSeverity, string> = { info: "ℹ️", warn: "⚠️", alert: "🚨" };

export function renderCard(pr: PullRequestInput, a: Analysis): string {
  const lines = [
    "<!-- oss-signal-gate -->",
    "## 🛡️ OSS Signal Gate",
    "",
    `**Maintainer attention: ${a.attention}** · ${a.stats.countedFiles} counted file(s) ` +
      `(+${a.stats.additions}/-${a.stats.deletions}), generated/lock/ignored files excluded.`,
    "",
  ];
  if (a.stats.pathRules) {
    const applied = a.stats.pathRules.filter((r) => r.countedFiles > 0);
    lines.push(
      applied.length
        ? `_Per-path rules applied: ${applied.map((r) =>
            r.pattern === null
              ? `default (${r.countedFiles} counted file(s))`
              : `\`${sanitizeInline(r.pattern)}\` (${r.countedFiles} counted file(s))`,
          ).join("; ")}._`
        : "_Per-path rules configured; no counted files to apply them to._",
      "",
    );
  }
  if (!a.signals.length) lines.push("✅ No signals. Nothing here needs special attention.");
  for (const s of a.signals) lines.push(`- ${ICON[s.severity]} **${s.title}** — ${s.detail}`);
  lines.push(
    "",
    "_Deterministic signals only: no AI-detection guessing, never auto-closes, " +
      "never comments or labels. Signals are prompts for a human look, not a verdict._",
  );
  return lines.join("\n");
}

/**
 * Batch triage: rank a queue of PRs so a maintainer knows where to look
 * first. This is not a second scoring system — every PR runs through the
 * exact same analyzePr (same config, same signals, same attention), and
 * the ranking is a deterministic, explainable ordering over those
 * existing outputs. There is no composite score.
 *
 * Ranking, in order (all descending except the last):
 *   1. maintainer attention (high > medium > low)
 *   2. highest signal severity (alert > warn > info > none)
 *   3. number of alert signals, then number of warn signals
 *      (info signals deliberately do not count here: contributor-history
 *      context such as `first-pr` must never move a PR up the queue)
 *   4. counted diff size (additions + deletions), then counted files
 *   5. input order (stable; earlier input wins an exact tie)
 *
 * Entries that could not be read/parsed are carried through as error
 * results after the ranked PRs, in input order — never silently dropped
 * and never ranked as if they were clean PRs.
 */
export type BatchEntryInput =
  | {
      /** Caller label for this PR (CLI: the file path, or `stdin:<line>`). */
      id?: string;
      pr: PullRequestInput;
    }
  | {
      id?: string;
      /** Why this entry could not be analyzed (unreadable/invalid input). */
      error: string;
    };

export interface BatchEntryResult {
  /** 1-based rank among analyzed PRs; null for error entries. */
  rank: number | null;
  /** Caller-supplied id, or `#<number>` / `pr-<n>` when none was given. */
  id: string;
  /** GitHub PR number when the input carried one, else null. */
  number: number | null;
  title: string | null;
  attention: Analysis["attention"] | null;
  /** Highest signal severity, or null when no signal fired / on error. */
  highestSeverity: SignalSeverity | null;
  signalCounts: Record<SignalSeverity, number> | null;
  /** Up to 3 signals, highest severity first (then analysis order). */
  keySignals: Signal[];
  /** Deterministic next-step hint derived from the signals; not a verdict. */
  suggestedAction: string;
  /** The full single-PR analysis, identical to analyzePr's output. */
  analysis: Analysis | null;
  error: string | null;
}

export interface BatchAnalysis {
  total: number;
  analyzed: number;
  errors: number;
  byAttention: Record<Analysis["attention"], number>;
  /** Ranked analyzed PRs first, then error entries in input order. */
  results: BatchEntryResult[];
}

const ATTENTION_RANK: Record<Analysis["attention"], number> = {
  high: 3,
  medium: 2,
  low: 1,
};
const SEVERITY_RANK: Record<SignalSeverity, number> = {
  alert: 3,
  warn: 2,
  info: 1,
};

function prNumber(pr: PullRequestInput): number | null {
  const n = pr?.number;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

function suggestedAction(analysis: Analysis): string {
  const ids = new Set(analysis.signals.map((s) => s.id));
  if (ids.has("forbidden-paths"))
    return "Check the forbidden-path policy before reviewing";
  if (ids.has("huge-diff"))
    return "Consider asking for a split before deep review";
  if (analysis.signals.some((s) => s.severity === "alert"))
    return "Review first — alert signal(s) need a deliberate look";
  if (analysis.signals.some((s) => s.severity === "warn"))
    return "Review after alerts; warning(s) to address";
  if (analysis.signals.length)
    return "Quick look when convenient (info only)";
  return "Likely a quick review (no signals)";
}

/**
 * Analyze and rank a batch of PRs under one shared config (resolved
 * once, then applied to every PR exactly as analyzePr would). Throws on
 * an empty batch — zero PRs is a caller error, not an empty success —
 * and on invalid config (ConfigError). Per-entry input problems are
 * passed in as `{ error }` entries by the caller (the CLI does this for
 * unreadable/invalid files) and come back as error results.
 */
export function analyzeBatch(
  entries: BatchEntryInput[],
  configInput?: unknown,
): BatchAnalysis {
  if (!Array.isArray(entries) || entries.length === 0)
    throw new Error("analyzeBatch requires at least one PR entry (got none).");
  const config = resolveConfig(configInput);

  const analyzed: (BatchEntryResult & { inputIndex: number })[] = [];
  const errored: BatchEntryResult[] = [];
  entries.forEach((entry, i) => {
    const e = entry as { id?: string; pr?: PullRequestInput; error?: string };
    if (!e || typeof e !== "object" || (e.pr === undefined && e.error === undefined)) {
      errored.push({
        rank: null,
        id: e?.id ?? `pr-${i + 1}`,
        number: null,
        title: null,
        attention: null,
        highestSeverity: null,
        signalCounts: null,
        keySignals: [],
        suggestedAction: "Fix the input and re-run",
        analysis: null,
        error: "entry has neither a PR nor an error message",
      });
      return;
    }
    if (e.error !== undefined) {
      errored.push({
        rank: null,
        id: e.id ?? `pr-${i + 1}`,
        number: null,
        title: null,
        attention: null,
        highestSeverity: null,
        signalCounts: null,
        keySignals: [],
        suggestedAction: "Fix the input and re-run",
        analysis: null,
        error: String(e.error),
      });
      return;
    }
    const pr = e.pr as PullRequestInput;
    const analysis = analyzePr(pr, config);
    const signalCounts: Record<SignalSeverity, number> = { alert: 0, warn: 0, info: 0 };
    for (const s of analysis.signals) signalCounts[s.severity]++;
    const highestSeverity: SignalSeverity | null = signalCounts.alert
      ? "alert"
      : signalCounts.warn
        ? "warn"
        : signalCounts.info
          ? "info"
          : null;
    const keySignals = analysis.signals
      .map((s, order) => ({ s, order }))
      .sort((a, b) => SEVERITY_RANK[b.s.severity] - SEVERITY_RANK[a.s.severity] || a.order - b.order)
      .slice(0, 3)
      .map(({ s }) => s);
    const number = prNumber(pr);
    analyzed.push({
      inputIndex: i,
      rank: null, // assigned after sorting
      id: e.id ?? (number !== null ? `#${number}` : `pr-${i + 1}`),
      number,
      title: typeof pr?.title === "string" ? pr.title : "",
      attention: analysis.attention,
      highestSeverity,
      signalCounts,
      keySignals,
      suggestedAction: suggestedAction(analysis),
      analysis,
      error: null,
    });
  });

  analyzed.sort((a, b) => {
    const byAttention = ATTENTION_RANK[b.attention!] - ATTENTION_RANK[a.attention!];
    if (byAttention) return byAttention;
    const sev = (r: BatchEntryResult) =>
      r.highestSeverity ? SEVERITY_RANK[r.highestSeverity] : 0;
    if (sev(b) !== sev(a)) return sev(b) - sev(a);
    if (b.signalCounts!.alert !== a.signalCounts!.alert)
      return b.signalCounts!.alert - a.signalCounts!.alert;
    if (b.signalCounts!.warn !== a.signalCounts!.warn)
      return b.signalCounts!.warn - a.signalCounts!.warn;
    const lines = (r: BatchEntryResult) =>
      r.analysis!.stats.additions + r.analysis!.stats.deletions;
    if (lines(b) !== lines(a)) return lines(b) - lines(a);
    if (b.analysis!.stats.countedFiles !== a.analysis!.stats.countedFiles)
      return b.analysis!.stats.countedFiles - a.analysis!.stats.countedFiles;
    return a.inputIndex - b.inputIndex;
  });
  analyzed.forEach((r, i) => (r.rank = i + 1));

  const byAttention: Record<Analysis["attention"], number> = {
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const r of analyzed) byAttention[r.attention!]++;

  return {
    total: entries.length,
    analyzed: analyzed.length,
    errors: errored.length,
    byAttention,
    results: [
      ...analyzed.map(({ inputIndex: _inputIndex, ...r }) => r),
      ...errored,
    ],
  };
}

/**
 * Escape text for one Markdown table cell: newlines collapse to spaces,
 * and `\`, `|`, backticks, and link brackets are escaped so a PR title
 * like `fix | [click](evil)` cannot break the table or smuggle a link.
 */
function escapeTableCell(text: string, max = 100): string {
  const flat = text.replace(/\s*\r?\n\s*/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return clipped
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

/** Render the ranked batch summary as a Markdown table. */
export function renderBatchSummary(batch: BatchAnalysis): string {
  const lines = [
    "<!-- oss-signal-gate -->",
    "## 🛡️ OSS Signal Gate — batch triage",
    "",
    `${batch.analyzed} PR(s) analyzed` +
      (batch.errors ? ` · ${batch.errors} input error(s)` : "") +
      ` · attention: ${batch.byAttention.high} high, ${batch.byAttention.medium} medium, ` +
      `${batch.byAttention.low} low. Ranked by attention, then highest severity, ` +
      "alert/warn counts, counted diff size, then input order.",
    "",
    "| # | PR | Title | Attention (top severity) | Key signals | Counted | Suggested next step |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of batch.results) {
    if (r.error !== null || !r.analysis) {
      lines.push(
        `| — | ${escapeTableCell(r.id)} | — | error | — | — | ${escapeTableCell(r.suggestedAction)} |`,
      );
      continue;
    }
    const counts = r.signalCounts!;
    const key = r.keySignals.length
      ? `🚨×${counts.alert} ⚠️×${counts.warn} ℹ️×${counts.info} — ` +
        r.keySignals.map((s) => `\`${s.id}\``).join(", ") +
        (r.analysis.signals.length > r.keySignals.length
          ? ` (+${r.analysis.signals.length - r.keySignals.length} more)`
          : "")
      : "✅ none";
    const label = r.number !== null ? `#${r.number} (${r.id})` : r.id;
    lines.push(
      `| ${r.rank} | ${escapeTableCell(label)} | ${escapeTableCell(r.title ?? "")} | ` +
        `${r.attention} (${r.highestSeverity ?? "none"}) | ${key} | ` +
        `${r.analysis.stats.countedFiles} file(s) (+${r.analysis.stats.additions}/-${r.analysis.stats.deletions}) | ` +
        `${escapeTableCell(r.suggestedAction)} |`,
    );
  }
  const errored = batch.results.filter((r) => r.error !== null);
  if (errored.length) {
    lines.push("", "**Input errors** (not analyzed, not ranked):");
    for (const r of errored)
      lines.push(`- \`${sanitizeInline(r.id)}\` — ${escapeTableCell(r.error!, 300)}`);
  }
  lines.push(
    "",
    "_Deterministic signals only: no AI-detection guessing, never auto-closes, " +
      "never comments or labels. Ranking is a triage order, not a verdict._",
  );
  return lines.join("\n");
}

/**
 * GitHub Actions workflow-command annotations (`--format github`):
 * alert signals become `::error`, warn `::warning`, info `::notice`,
 * so signals show up in the Actions log / PR checks UI without
 * scraping the job summary. The level reflects the signal's own
 * severity, never `--fail-on`; the exit code alone decides whether
 * the job goes red, exactly as with the other formats.
 *
 * GitHub displays at most 10 annotations per severity per step;
 * beyond that, signals are counted in one trailing `::notice`
 * summary (pointing at `--format json` for the full list) instead
 * of being silently dropped by the runner. A clean run emits one
 * `::notice` so "ran and found nothing" is visible in the log.
 *
 * All untrusted text (PR title, file paths inside signal details,
 * batch ids, error messages) is escaped per the workflow-commands
 * spec, so no PR can forge another command or break out of the
 * title property.
 */
export const GITHUB_ANNOTATION_LIMIT_PER_SEVERITY = 10;

export interface GithubAnnotationsOptions {
  /**
   * Maximum annotations emitted per severity before the remainder is
   * folded into one summary `::notice`. Default:
   * {@link GITHUB_ANNOTATION_LIMIT_PER_SEVERITY} (10), GitHub's
   * per-step display limit. Must be a non-negative integer; 0 folds
   * every signal into the summary.
   */
  maxPerSeverity?: number;
}

/**
 * Escape a workflow-command message body: `%` first (so the escapes
 * themselves are not re-escaped), then CR and LF. Without this,
 * untrusted text could inject a newline and forge a second workflow
 * command (e.g. a fake `::error`) into the runner log.
 */
const githubEscapeData = (value: string): string =>
  value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/**
 * Escape a workflow-command property value (`title=`, …): the
 * message-body escapes plus `:` and `,`, which delimit properties.
 */
const githubEscapeProperty = (value: string): string =>
  githubEscapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

const GITHUB_COMMAND: Record<SignalSeverity, string> = {
  alert: "error",
  warn: "warning",
  info: "notice",
};

/** Shared per-step annotation budget across one render (batch shares it). */
class GithubAnnotationBudget {
  private shown: Record<SignalSeverity, number> = { alert: 0, warn: 0, info: 0 };
  private hidden: Record<SignalSeverity, number> = { alert: 0, warn: 0, info: 0 };
  readonly lines: string[] = [];
  constructor(private limit: number) {}
  /** Emit one annotation, or fold it into the hidden count past the cap. */
  emit(severity: SignalSeverity, title: string, message: string): void {
    if (this.shown[severity] >= this.limit) {
      this.hidden[severity]++;
      return;
    }
    this.shown[severity]++;
    const chars = Array.from(title);
    const capped = chars.length <= 200 ? title : `${chars.slice(0, 200).join("")}…`;
    this.lines.push(
      `::${GITHUB_COMMAND[severity]} title=${githubEscapeProperty(capped)}::${githubEscapeData(message)}`,
    );
  }
  /** Trailing summary for anything folded away; empty when nothing was. */
  summary(): string[] {
    const parts = (Object.keys(this.hidden) as SignalSeverity[])
      .filter((s) => this.hidden[s] > 0)
      .map((s) => `${this.hidden[s]} more ${s} signal(s)`);
    if (!parts.length) return [];
    return [
      `::notice title=${githubEscapeProperty("oss-signal-gate")}::${githubEscapeData(
        `oss-signal-gate: ${parts.join(", ")} not shown (GitHub displays at most ` +
          `${this.limit} annotations per severity per step); ` +
          "re-run with --format json for the full list.",
      )}`,
    ];
  }
}

function githubBudget(options: GithubAnnotationsOptions): GithubAnnotationBudget {
  const limit = options.maxPerSeverity ?? GITHUB_ANNOTATION_LIMIT_PER_SEVERITY;
  if (!Number.isInteger(limit) || limit < 0)
    throw new RangeError(`maxPerSeverity must be a non-negative integer, got ${limit}`);
  return new GithubAnnotationBudget(limit);
}

function emitSignals(
  budget: GithubAnnotationBudget,
  signals: Signal[],
  prefix: string,
): void {
  for (const s of signals)
    budget.emit(s.severity, `${prefix}${s.id}`, `${s.title} — ${s.detail}`);
}

/** Render one PR's analysis as GitHub Actions annotations. */
export function renderGithubAnnotations(
  pr: PullRequestInput,
  a: Analysis,
  options: GithubAnnotationsOptions = {},
): string {
  const budget = githubBudget(options);
  const number = prNumber(pr);
  const label = number !== null ? `PR #${number}` : "PR";
  if (!a.signals.length)
    return (
      `::notice title=${githubEscapeProperty("oss-signal-gate")}::${githubEscapeData(
        `oss-signal-gate: ${label} — no signals (attention: ${a.attention}, ` +
          `${a.stats.countedFiles} counted file(s)). Nothing here needs special attention.`,
      )}`
    );
  emitSignals(budget, a.signals, "oss-signal-gate: ");
  return [...budget.lines, ...budget.summary()].join("\n");
}

/**
 * Render a batch as GitHub Actions annotations. The per-severity cap
 * is shared across the whole batch (GitHub's budget is per step, not
 * per PR); each annotation title carries the PR label so the log
 * stays attributable. Input errors become `::error` annotations —
 * they are why the CLI exits 2 — and count against the alert budget.
 * A batch with no signals and no errors emits one `::notice`.
 */
export function renderBatchGithubAnnotations(
  batch: BatchAnalysis,
  options: GithubAnnotationsOptions = {},
): string {
  const budget = githubBudget(options);
  for (const r of batch.results) {
    const label = r.number !== null ? `#${r.number} (${r.id})` : r.id;
    if (r.error !== null || !r.analysis) {
      budget.emit(
        "alert",
        `oss-signal-gate: ${label}: input error`,
        `${label}: input error — ${r.error ?? "not analyzed"}. Fix the input and re-run.`,
      );
      continue;
    }
    emitSignals(budget, r.analysis.signals, `oss-signal-gate: ${label}: `);
  }
  if (!budget.lines.length && !budget.summary().length)
    return (
      `::notice title=${githubEscapeProperty("oss-signal-gate")}::${githubEscapeData(
        `oss-signal-gate: batch — ${batch.analyzed} PR(s) analyzed, no signals ` +
          `(attention: ${batch.byAttention.high} high, ${batch.byAttention.medium} medium, ` +
          `${batch.byAttention.low} low).`,
      )}`
    );
  return [...budget.lines, ...budget.summary()].join("\n");
}
