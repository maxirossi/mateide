// Execution audit, on the sanitized record of the first real run plus hostile text planted in it. No inference.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectClaude } from "../src/audit/claudeSource.ts";
import { unifiedDiff } from "../src/audit/diff.ts";
import { csv } from "../src/audit/render.ts";
import { ExecutionAuditService } from "../src/audit/service.ts";
import { unzip } from "../src/lifecycle/zip.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/lifecycle-run", import.meta.url));
const ID = readdirSync(FIXTURE).find((f) => f.endsWith(".jsonl")).slice(0, -6);
const tmp = mkdtempSync(join(tmpdir(), "mate-audit-"));
let n = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  n++;
};

const root = join(tmp, "mate-notes");
const transcripts = join(tmp, "transcripts");
cpSync(FIXTURE, transcripts, { recursive: true });
mkdirSync(join(root, ".mateide", "native"), { recursive: true });
writeFileSync(join(root, ".mateide", "native", "plan.md"), "- AC1 notes can be created\n- [x] data\n");
writeFileSync(join(root, "app.py"), 'import os\nimport requests\nTOKEN = "abcdefgh12345678"  # someone@example.com\neval("1")\n');
writeFileSync(join(root, ".env"), "SECRET=hidden-value-123\n");
const main = join(transcripts, `${ID}.jsonl`);
const HOSTILE = "</script><img src=x onerror=alert(1)>";
writeFileSync(main, readFileSync(main, "utf8").replace("Capa de datos SQLite en Python", HOSTILE));

const data = collectClaude(root, ID, transcripts);

await t("invocations are separated, and a resumed agent counts twice", () => {
  assert.equal(data.invocations.length, 9);
  assert.equal(data.invocations.filter((i) => i.agent === "mate-reviewer").length, 2);
  assert.equal(data.invocations.filter((i) => i.phase === "correction").length, 1);
  assert.equal(data.invocations.filter((i) => i.phase === "discarded").length, 1);
  assert.equal(data.interventions.length, 1);
});

await t("per-invocation tokens add up to the session total", () => {
  const sum = (x) => x.input + x.output + x.cacheRead + x.cacheWrite;
  assert.equal(data.invocations.reduce((s, i) => s + sum(i.tokens), 0) + sum(data.coordinator.tokens), sum(data.tokens));
});

await t("static analysis reports dependencies and risks without running anything", () => {
  assert.ok(data.dependencies.includes("python: requests"));
  assert.ok(data.findings.some((f) => f.location === "app.py:4" && f.severity === "high"));
});

await t("what the records do not say stays unknown", () => {
  assert.equal(data.requirements[0].status, "UNKNOWN");
  assert.equal(data.metrics.find((m) => m.name === "Self-healing").value, "N/A");
});

const out = join(tmp, "report");
const result = new ExecutionAuditService().generate(data, out);

await t("the report has the required structure and both archives", () => {
  for (const f of ["00-executive-summary.md", "16-recommendations.md", "index.html", "audit.json", "manifest.json", "diagrams/sequence.mmd", "metrics/metrics.csv", "agents/mate-frontend.md"]) assert.ok(existsSync(join(out, f)), f);
  assert.ok(unzip(readFileSync(result.zip)).has("index.html"));
  const ai = unzip(readFileSync(result.aiZip));
  assert.ok(ai.has("09-incidents.md") && ai.has("audit.json") && !ai.has("index.html"));
});

await t("secrets, personal data and .env never reach the files", () => {
  const all = [...unzip(readFileSync(result.zip)).values()].join("\n");
  for (const bad of ["abcdefgh12345678", "someone@example.com", "hidden-value-123", root]) assert.ok(!all.includes(bad), bad);
});

await t("agent text cannot become markup or a spreadsheet formula", () => {
  const page = readFileSync(result.html, "utf8");
  assert.ok(!page.includes(HOSTILE));
  assert.equal(page.match(/<\/script>/g).length, 2);
  assert.match(page, /default-src 'none'/);
  assert.match(csv(["a"], [["=HYPERLINK(1)"]]), /"'=HYPERLINK/);
});

await t("diffs keep only what changed, with context", () => {
  assert.equal(unifiedDiff("a\nb\nc\n", "a\nB\nc\n", "f"), "--- a/f\n+++ b/f\n@@ -1 +1 @@\n a\n-b\n+B\n c\n \n");
  assert.equal(unifiedDiff("a", "a", "f"), "");
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} audit tests passed`);
