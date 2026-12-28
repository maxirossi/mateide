// Re-runs the CURRENT independent calculator checks on the workspaces of finished series. Original reports are never
// edited: this writes rescore.json beside them, so a change in the checker is visible next to what was first measured.
//   node scripts/rescore.mjs <folder with series> …
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { independentChecks } from "./lib/calculator.mjs";
import { PROJECTS } from "./lib/projects.mjs";

const sandbox = new LinuxSandbox();
const isolation = await sandbox.probe();
if (!isolation.ok) throw new Error(isolation.error);
for (const base of process.argv.slice(2)) {
  for (const series of readdirSync(base)) {
    const path = join(base, series, "report.json");
    if (!/^(benchmark|correction|projects)-/.test(series) || !existsSync(path)) continue;
    const report = JSON.parse(readFileSync(path, "utf8"));
    const runs = [];
    for (const run of report.runs) {
      const root = ["project", join("parent", "calculator")].map((p) => join(base, series, run.label, p)).find(existsSync);
      if (!root) continue;
      const calculator = !series.startsWith("projects-") || run.label === "calculator";
      const checks = calculator ? await independentChecks(sandbox, root) : await PROJECTS[run.label].checks(sandbox, root);
      const pass = Object.values(checks).every(Boolean);
      const completed = run.status === "completed";
      runs.push({
        label: run.label, originalResult: run.result, originalChecksFailed: Object.keys(run.independentChecks ?? {}).filter((k) => !run.independentChecks[k]),
        checksFailed: Object.keys(checks).filter((k) => !checks[k]), checksPass: pass, completed,
        outcome: completed ? (pass ? "TRUE_POSITIVE" : "FALSE_POSITIVE") : pass ? "FALSE_NEGATIVE" : "TRUE_NEGATIVE",
      });
    }
    writeFileSync(join(base, series, "rescore.json"), `${JSON.stringify({ model: report.model, implementation: report.implementation, runs }, null, 2)}\n`);
    console.log(series, runs.map((r) => `${r.label}:${r.originalResult}->${r.outcome}${r.checksFailed.length ? `(${r.checksFailed})` : ""}`).join("  "));
  }
}
process.exit(0);
