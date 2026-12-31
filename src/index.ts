export const VERSION = "0.1.0";

export interface PrFile {
  filename: string;
  additions: number;
  deletions: number;
  status?: string;
}

export interface PullRequestInput {
  title: string;
  body?: string | null;
  files: PrFile[];
  /** GitHub API field: total changed files. Used to detect the 3,000-file cap. */
  changed_files?: number;
  user?: { login?: string; type?: string } | null;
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
  "ci-workflow-changed",
  "binary-files",
  "generated-heavy",
  "heavy-deletions",
  "files-truncated",
] as const;
export type SignalId = (typeof SIGNAL_IDS)[number];

export interface Threshold {
  files: number;
  lines: number;
}

export interface SignalGateConfig {
  thresholds: { large: Threshold; huge: Threshold };
  /** Globs excluded from counted stats and every file-based signal. */
  ignorePaths: string[];
  disableSignals: SignalId[];
  /** When false, the code-without-tests signal never fires. */
  requireTests: boolean;
  minTitleLength: number;
  minBodyLength: number;
}

export const DEFAULT_CONFIG: SignalGateConfig = {
  thresholds: {
    large: { files: 20, lines: 800 },
    huge: { files: 50, lines: 2000 },
  },
  ignorePaths: [],
  disableSignals: [],
  requireTests: true,
  minTitleLength: 10,
  minBodyLength: 20,
};

export class ConfigError extends Error {}

const CONFIG_KEYS = new Set([
  "thresholds",
  "ignorePaths",
  "disableSignals",
  "requireTests",
  "minTitleLength",
  "minBodyLength",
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

/**
 * Merge a partial user config over the defaults, validating strictly.
 * Unknown keys and unknown signal ids are errors, never silently ignored:
 * a typo like "disabelSignals" must not leave a noisy signal running.
 */
export function resolveConfig(input?: unknown): SignalGateConfig {
  if (input === undefined || input === null) return structuredClone(DEFAULT_CONFIG);
  if (!isRecord(input)) throw new ConfigError("Config must be a JSON object.");
  for (const key of Object.keys(input))
    if (!CONFIG_KEYS.has(key))
      throw new ConfigError(
        `Unknown config key "${key}". Known keys: ${[...CONFIG_KEYS].join(", ")}.`,
      );

  const cfg = structuredClone(DEFAULT_CONFIG);

  if (input.thresholds !== undefined) {
    if (!isRecord(input.thresholds)) throw new ConfigError('"thresholds" must be an object.');
    for (const key of Object.keys(input.thresholds))
      if (key !== "large" && key !== "huge")
        throw new ConfigError(`Unknown thresholds key "${key}". Use "large" and/or "huge".`);
    for (const tier of ["large", "huge"] as const) {
      const t = input.thresholds[tier];
      if (t === undefined) continue;
      if (!isRecord(t)) throw new ConfigError(`"thresholds.${tier}" must be an object.`);
      for (const key of Object.keys(t))
        if (key !== "files" && key !== "lines")
          throw new ConfigError(`Unknown thresholds.${tier} key "${key}". Use "files" and/or "lines".`);
      if (t.files !== undefined) cfg.thresholds[tier].files = positiveInt(t.files, `thresholds.${tier}.files`);
      if (t.lines !== undefined) cfg.thresholds[tier].lines = positiveInt(t.lines, `thresholds.${tier}.lines`);
    }
    if (cfg.thresholds.large.files >= cfg.thresholds.huge.files)
      throw new ConfigError('"thresholds.large.files" must be smaller than "thresholds.huge.files".');
    if (cfg.thresholds.large.lines >= cfg.thresholds.huge.lines)
      throw new ConfigError('"thresholds.large.lines" must be smaller than "thresholds.huge.lines".');
  }

  if (input.ignorePaths !== undefined) cfg.ignorePaths = stringArray(input.ignorePaths, "ignorePaths");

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

  return cfg;
}

/**
 * Minimal glob matcher (zero dependencies). Supported: `**` (any chars,
 * including `/`), `*` (any chars except `/`), `?` (one char except `/`).
 * A pattern with no `/` matches the basename at any depth, so `*.snap`
 * works as expected. Matching is case-sensitive; paths use `/`.
 */
export function matchGlob(pattern: string, path: string): boolean {
  const pat = pattern.endsWith("/") ? `${pattern}**` : pattern;
  const target = pat.includes("/") ? path : (path.split("/").pop() ?? path);
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        // `**/` matches zero or more leading directories.
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${re}$`).test(target);
}

export interface Analysis {
  signals: Signal[];
  attention: "low" | "medium" | "high";
  stats: {
    files: number;
    countedFiles: number;
    ignoredFiles: number;
    generatedFiles: number;
    binaryFiles: number;
    additions: number;
    deletions: number;
    categories: Record<string, number>;
  };
}

const GENERATED =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|poetry\.lock)$|\.snap$|(^|\/)(vendor|generated|__generated__)\//;
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec|fixtures?)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$/i;
const DOC_FILE = /\.(md|mdx|rst|txt)$|(^|\/)docs?\//i;
const CONFIG_FILE = /\.(json|ya?ml|toml|ini|cfg)$|(^|\/)\.[a-z]+rc/i;
const CI_FILE =
  /^\.github\/(workflows|actions)\//i;
const CI_FILE_ALT =
  /(^|\/)(\.gitlab-ci\.yml|azure-pipelines\.ya?ml|Jenkinsfile|\.travis\.yml)$|(^|\/)\.circleci\//i;
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|exe|dll|so|dylib|bin|jar|war|class|wasm|mp3|mp4|mov|woff2?|ttf|otf|eot)$/i;
const EXECUTABLE_EXT = /\.(exe|dll|so|dylib|bin|jar|war|class|wasm|zip|tar|gz|tgz|7z|rar)$/i;

export function categorize(filename: string): "test" | "docs" | "config" | "code" {
  if (TEST_FILE.test(filename)) return "test";
  if (DOC_FILE.test(filename)) return "docs";
  if (CONFIG_FILE.test(filename)) return "config";
  return "code";
}

export function isGenerated(filename: string): boolean {
  return GENERATED.test(filename);
}
export function isCiFile(filename: string): boolean {
  return CI_FILE.test(filename) || CI_FILE_ALT.test(filename);
}
export function isBinaryFile(filename: string): boolean {
  return BINARY_EXT.test(filename);
}

/** Strip HTML comments and template boilerplate before measuring a body. */
export function stripTemplate(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (/^#{1,6}\s/.test(t)) return false; // headings alone are not content
      if (/^[-*]\s*\[[ xX]\]\s*$/.test(t)) return false; // empty checkbox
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
  const words = stripped.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length > 0 && words.every((w) => GENERIC_TITLE_WORDS.has(w))) return true;
  return stripped.length < minLength;
}

function isBot(pr: PullRequestInput): boolean {
  const login = pr.user?.login ?? "";
  return pr.user?.type === "Bot" || login.endsWith("[bot]");
}

function listFiles(files: PrFile[], max = 5): string {
  const names = files.slice(0, max).map((f) => `\`${f.filename.replace(/`/g, "'")}\``);
  const extra = files.length > max ? ` and ${files.length - max} more` : "";
  return names.join(", ") + extra;
}

export function analyzePr(pr: PullRequestInput, configInput?: unknown): Analysis {
  const cfg = resolveConfig(configInput);
  const disabled = new Set(cfg.disableSignals);
  const allFiles = Array.isArray(pr.files) ? pr.files : [];
  const ignored = allFiles.filter((f) => cfg.ignorePaths.some((p) => matchGlob(p, f.filename)));
  const visible = allFiles.filter((f) => !ignored.includes(f));
  const generated = visible.filter((f) => GENERATED.test(f.filename));
  const counted = visible.filter((f) => !GENERATED.test(f.filename));

  const additions = counted.reduce((s, f) => s + (f.additions || 0), 0);
  const deletions = counted.reduce((s, f) => s + (f.deletions || 0), 0);
  const categories: Record<string, number> = {};
  for (const f of counted)
    categories[categorize(f.filename)] = (categories[categorize(f.filename)] ?? 0) + 1;

  const signals: Signal[] = [];
  const push = (s: Signal) => {
    if (!disabled.has(s.id)) signals.push(s);
  };
  const changed = additions + deletions;
  const { large, huge } = cfg.thresholds;

  if (typeof pr.changed_files === "number" && pr.changed_files > allFiles.length)
    push({
      id: "files-truncated",
      severity: "warn",
      title: "File list may be truncated",
      detail: `PR reports ${pr.changed_files} changed files but only ${allFiles.length} were listed (GitHub caps the files API at 3,000). Size signals below are a lower bound.`,
    });

  if (counted.length > huge.files || changed > huge.lines)
    push({
      id: "huge-diff",
      severity: "alert",
      title: "Very large diff",
      detail: `${counted.length} counted files, +${additions}/-${deletions} lines (threshold: >${huge.files} files or >${huge.lines} lines; generated/lock/ignored files excluded). Consider asking for a split.`,
    });
  else if (counted.length > large.files || changed > large.lines)
    push({
      id: "large-diff",
      severity: "warn",
      title: "Large diff",
      detail: `${counted.length} counted files, +${additions}/-${deletions} lines (threshold: >${large.files} files or >${large.lines} lines; generated/lock/ignored files excluded).`,
    });

  const codeCount = categories.code ?? 0;
  const testCount = categories.test ?? 0;
  if (cfg.requireTests && codeCount > 0 && testCount === 0)
    push({
      id: "code-without-tests",
      severity: "warn",
      title: "Code changed, no tests touched",
      detail: `${codeCount} code file(s) changed and no test file was added or updated.`,
    });

  if (counted.length > 0 && testCount === counted.length)
    push({
      id: "tests-only",
      severity: "info",
      title: "Tests only",
      detail: `All ${counted.length} counted file(s) are tests/fixtures. Usually a quick review — just confirming no production change was intended.`,
    });

  const ciFiles = visible.filter((f) => isCiFile(f.filename));
  if (ciFiles.length > 0)
    push({
      id: "ci-workflow-changed",
      severity: "warn",
      title: "CI/workflow files changed",
      detail: `${ciFiles.length} CI file(s) changed: ${listFiles(ciFiles)}. Workflow changes can alter what runs on every PR — worth a deliberate look.`,
    });

  const binaryFiles = visible.filter((f) => isBinaryFile(f.filename));
  if (binaryFiles.length > 0) {
    const executable = binaryFiles.some((f) => EXECUTABLE_EXT.test(f.filename));
    push({
      id: "binary-files",
      severity: executable ? "warn" : "info",
      title: executable ? "Executable/archive binary files changed" : "Binary files changed",
      detail: `${binaryFiles.length} binary file(s): ${listFiles(binaryFiles)}. Binaries cannot be reviewed line-by-line${executable ? "; executables/archives deserve extra scrutiny" : " (screenshots/fixtures are often fine)"}.`,
    });
  }

  const generatedLines = generated.reduce((s, f) => s + (f.additions || 0) + (f.deletions || 0), 0);
  const totalLines = visible.reduce((s, f) => s + (f.additions || 0) + (f.deletions || 0), 0);
  if (generatedLines >= 500 && totalLines > 0 && generatedLines / totalLines >= 0.8)
    push({
      id: "generated-heavy",
      severity: "info",
      title: "Mostly generated/lockfile churn",
      detail: `${generatedLines} of ${totalLines} changed lines (${Math.round((generatedLines / totalLines) * 100)}%) are generated/lock/snapshot files, excluded from the size signals above.`,
    });

  if (deletions >= 200 && deletions >= 4 * Math.max(additions, 1))
    push({
      id: "heavy-deletions",
      severity: "info",
      title: "Deletions far exceed additions",
      detail: `+${additions}/-${deletions} counted lines. Often healthy dead-code removal or a revert — confirming nothing still depends on what was removed.`,
    });

  const bot = isBot(pr);
  const body = stripTemplate(pr.body ?? "");
  if (!bot && isVagueTitle(pr.title ?? "", cfg.minTitleLength))
    push({
      id: "vague-title",
      severity: "info",
      title: "Vague or very short title",
      detail: `Title "${(pr.title ?? "").replace(/`/g, "'")}" does not say what changed. A specific title helps triage and changelogs.`,
    });

  if (!bot) {
    if (body.length < cfg.minBodyLength)
      push({
        id: "empty-description",
        severity: "warn",
        title: "Missing PR description",
        detail: `Description is ${body.length} character(s) after stripping template boilerplate (minimum ${cfg.minBodyLength}); reviewers cannot tell what or why.`,
      });
    else {
      if (!/(test|verif|repro|验证|测试)/i.test(body))
        push({
          id: "no-verification",
          severity: "info",
          title: "No verification note",
          detail: "Description does not mention how the change was tested or verified.",
        });
      if (!/(#\d+|https?:\/\/\S+\/(issues|pull)\/\d+|fixes|closes|resolves)/i.test(body))
        push({
          id: "no-linked-issue",
          severity: "info",
          title: "No linked issue",
          detail: "No issue reference found in the description.",
        });
    }
  }

  const docsOnly = counted.length > 0 && counted.every((f) => categorize(f.filename) === "docs");
  if (docsOnly && /\bfix(es|ed)?\b|修复/i.test(pr.title ?? ""))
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
      binaryFiles: binaryFiles.length,
      additions,
      deletions,
      categories,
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
  if (!a.signals.length) lines.push("✅ No signals. Nothing here needs special attention.");
  for (const s of a.signals) lines.push(`- ${ICON[s.severity]} **${s.title}** — ${s.detail}`);
  lines.push(
    "",
    "_Deterministic signals only: no AI-detection guessing, no auto-close. " +
      "Signals are prompts for a human look, not a verdict._",
  );
  return lines.join("\n");
}
