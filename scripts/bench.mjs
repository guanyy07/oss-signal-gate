// Core-engine micro-benchmark on synthetic PR payloads. Measures analyzePr
// only: no CLI startup, no GitHub API. Numbers are machine-dependent;
// reproduce with `npm run bench` (builds first) before quoting them.
import { analyzePr } from "../dist/src/index.js";

function syntheticPr(files) {
  return {
    title: "feat: add a reasonably described feature",
    body: "Fixes #1. Verified with npm test and a manual repro of the flow.",
    files: Array.from({ length: files }, (_, i) => ({
      filename: i % 10 === 0 ? `test/mod${i}.test.ts` : `src/pkg${i % 25}/mod${i}.ts`,
      additions: 20,
      deletions: 5,
      status: "modified",
    })),
  };
}
// Also exercise ignorePaths glob matching, the historical hot spot.
const config = { ignorePaths: ["dist/**", "build/**", "**/*.snap", "vendor/**"] };

console.log(`node ${process.version} · analyzePr only (no CLI startup, no API)`);
for (const files of [10, 200, 3000]) {
  const pr = syntheticPr(files);
  const iterations = files >= 3000 ? 200 : files >= 200 ? 2000 : 20000;
  for (let i = 0; i < 20; i++) analyzePr(pr, config); // warmup
  const start = performance.now();
  let sink = 0;
  for (let i = 0; i < iterations; i++) sink += analyzePr(pr, config).signals.length;
  const ms = performance.now() - start;
  console.log(
    `${String(files).padStart(5)} files · ${iterations} runs · ` +
      `${(ms / iterations).toFixed(3)} ms/op · ${Math.round(iterations / (ms / 1000))} ops/s (sink=${sink})`,
  );
}
