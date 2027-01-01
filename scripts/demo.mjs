// Reproducible demo: runs the built CLI on the bundled examples and prints
// exactly what a user sees (command, stdout, exit code). No network, no token.
// README's example card is pasted from this output; CI runs it so the two
// cannot silently drift apart. Run via `npm run demo` (builds first).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cases = [
  ["examples/clean-pr.json", "low"],
  ["examples/docs-pr.json", "low"],
  ["examples/low-effort-large-pr.json", "high"],
];
let failed = false;
for (const [file, expected] of cases) {
  const args = ["dist/src/cli.js", file, "--no-config"];
  console.log(`$ node ${args.join(" ")}`);
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  console.log(`[exit ${r.status}]`);
  console.log();
  if (r.status !== 0 || !r.stdout.includes(`Maintainer attention: ${expected}`)) {
    console.error(`demo check failed for ${file}: expected attention ${expected}, exit 0`);
    failed = true;
  }
}
// Batch triage over the same three examples: the high-attention PR must
// rank first and the clean PR last, whatever order they are passed in.
{
  const args = [
    "dist/src/cli.js", "batch",
    "examples/clean-pr.json",
    "examples/docs-pr.json",
    "examples/low-effort-large-pr.json",
    "--no-config",
  ];
  console.log(`$ node ${args.join(" ")}`);
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  console.log(`[exit ${r.status}]`);
  const rows = r.stdout.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  if (
    r.status !== 0 ||
    rows.length !== 3 ||
    !rows[0].includes("low-effort-large-pr.json") ||
    !rows[2].includes("clean-pr.json")
  ) {
    console.error("demo check failed for batch: expected low-effort first, clean last, exit 0");
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
