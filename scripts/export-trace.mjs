// Writes the trace of one run as JSON and Mermaid, both from the same projection. Reads only.
//   node scripts/export-trace.mjs <project> <run-id> <out-prefix> [--verified]
import { writeFileSync } from "node:fs";
import { checkTrace, toMermaid, traceRun } from "../src/execution/trace.ts";

const [root, key, out, flag] = process.argv.slice(2);
const trace = root && key && out ? traceRun(root, key) : null;
if (!trace) {
  console.error("usage: node scripts/export-trace.mjs <project> <run-id> <out-prefix> [--verified]");
  process.exit(1);
}
const problems = checkTrace(trace);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
writeFileSync(`${out}.json`, `${JSON.stringify(trace, null, 2)}\n`);
writeFileSync(`${out}.mmd`, toMermaid(trace, flag === "--verified"));
