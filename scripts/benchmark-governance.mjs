// Runs the regression scenarios and scores them. Usage: npm run benchmark:governance [-- output-folder]
// ENGINE_CAPABILITY_SCORE comes from those scenarios. REAL_EXECUTION_SCORE needs a real product built by real agents:
// none is run here, so every control of it is UNKNOWN.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fromScenarios, MINIMUM, score } from "../src/autonomous/governance/scoring.ts";

const tmp = mkdtempSync(join(tmpdir(), "mate-bench-"));
const out = resolve(process.argv[2] ?? "artifacts/benchmark-governance");
const file = join(tmp, "results.json");
const run = spawnSync(process.execPath, ["scripts/test-governance.mjs"], { env: { ...process.env, GOVERNANCE_RESULTS: file }, encoding: "utf8", timeout: 600_000 });
let results;
try {
  results = new Map(JSON.parse(readFileSync(file, "utf8")));
} catch {
  console.error(run.stdout, run.stderr, "\nThe scenarios did not finish: there is nothing to score.");
  process.exit(1);
}
rmSync(tmp, { recursive: true, force: true });

const engine = score("ENGINE_CAPABILITY_SCORE", fromScenarios(results));
const real = score("REAL_EXECUTION_SCORE", () => "UNKNOWN");
const table = (card) => [
  `## ${card.kind}`, "", `complete: **${card.complete}** · approved: **${card.approved}** · critical failures: ${card.criticalFailures.join(", ") || "none"}`, "",
  "| Dimension | Area | Target | Score | Weight measured | Unknown controls |", "|---|---|---|---|---|---|",
  ...card.dimensions.map((d) => `| ${d.id} | ${d.area} | ${d.target} | ${d.score} | ${Math.round(d.measuredPart * 100)} % | ${d.unknown.join(", ") || "-"} |`), "",
].join("\n");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "scenarios.txt"), run.stdout);
writeFileSync(join(out, "scorecard.json"), JSON.stringify({ scenarios: [...results], engine, real }, null, 2));
writeFileSync(join(out, "scorecard.md"), `# Scorecard\n\nRubric v${engine.rubricVersion}, hash \`${engine.rubricHash}\`. Minimum per dimension: ${MINIMUM}. No averages.\nA score here says what the engine does under controlled tests with scripted agents, not what a real run achieves.\n\n${table(engine)}\n${table(real)}`);
console.log(readFileSync(join(out, "scorecard.md"), "utf8"));
console.log(`${[...results.values()].filter(Boolean).length}/${results.size} scenarios passed. Written to ${out}`);
process.exit(run.status ?? 1);
