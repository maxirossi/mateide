// Real runs against the local Ollama: no fake inference and no manual edits.
//   node scripts/e2e-reliability.mjs correction [--only A,C] [--model llama3:latest]
//   node scripts/e2e-reliability.mjs benchmark  [--runs 5]   [--model llama3:latest]
// Permissions for the dedicated workspace are granted before each run; any question asked later counts as a human
// intervention. Evidence (database, workspace, report.json) stays in artifacts/reliability/<series>/.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { OllamaProvider } from "../src/autonomous/ollama.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { workspaceId } from "../src/autonomous/workspace.ts";
import { calculatorProject, independentChecks, PROMPT, SCENARIOS } from "./lib/calculator.mjs";

const [mode, ...rest] = process.argv.slice(2);
const option = (name, fallback) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : fallback);
if (!["correction", "benchmark"].includes(mode)) throw new Error("usage: e2e-reliability.mjs correction|benchmark");
const model = option("model", "llama3:latest");
const root = new URL("..", import.meta.url).pathname;

/** Identifies the implementation measured: a change of code starts a new series. */
const version = () => {
  const hash = createHash("sha256");
  for (const dir of ["src/autonomous", "src/project"]) for (const f of readdirSync(join(root, dir)).sort()) hash.update(readFileSync(join(root, dir, f)));
  return hash.digest("hex").slice(0, 12);
};

const series = `${mode}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
const out = join(root, "artifacts", "reliability", series);
mkdirSync(out, { recursive: true });

const sandbox = new LinuxSandbox();
const isolation = await sandbox.probe();
if (!isolation.ok) throw new Error(isolation.error);
const provider = new OllamaProvider();
await provider.assertLocalModel(model);

const classify = (run, interventions, checksPass) => {
  if (run.status === "completed") return !checksPass ? "FAILED_VALIDATION" : run.summary.corrections ? "SUCCESS_AFTER_CORRECTION" : "SUCCESS_FIRST_ATTEMPT";
  if (run.reason === "permission_denied") return "BLOCKED_PERMISSIONS";
  if (run.reason === "isolation_unavailable") return "BLOCKED_ISOLATION";
  if (["token_budget_exhausted", "llm_request_limit", "time_limit", "tool_call_limit"].includes(run.reason)) return "EXHAUSTED_BUDGET";
  if (["invalid_model_responses", "no_progress", "retries_exhausted", "review_rejected", "no_tests_executed"].includes(run.reason)) return "FAILED_MODEL";
  if (run.reason === "final_regression_failed") return "FAILED_VALIDATION";
  return "FAILED_RUNTIME";
};

async function one(label, scenario) {
  const base = join(out, label);
  const data = join(base, "data");
  mkdirSync(data, { recursive: true });
  let record = null;
  let workspace = join(base, "project");
  if (scenario) {
    mkdirSync(join(base, "parent"), { recursive: true });
    record = calculatorProject(join(base, "parent"), "calculator", scenario, model);
    workspace = record.path;
  } else mkdirSync(workspace);
  const initial = scenario ? await independentChecks(sandbox, workspace) : null;
  const store = new Store(join(data, "ai.sqlite"));
  const events = [];
  let interventions = 0;
  const engine = new Engine({
    store, provider, sandbox, dataDir: data, projects: (path) => (record && path === record.path ? record : null),
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") {
        interventions++;
        setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
      }
      if (["qa.failed", "qa.passed", "task.assigned", "agent.completed"].includes(e.type)) console.log(`  [${label}] ${e.type} ${e.agentId ?? ""} ${String(e.data.detail ?? e.data.title ?? e.data.error ?? "").split("\n")[0].slice(0, 170)}`);
    },
  });
  const grant = (agentId, capability) => engine.permissions.decide({ workspaceId: workspaceId(workspace), agentId, capability, resourceScope: workspace, runId: "" }, "allow_workspace");
  for (const agent of ["mate-developer", "mate-qa", "mate-reviewer"]) grant(agent, "filesystem.read");
  grant("mate-developer", "filesystem.write");
  grant("mate-developer", "filesystem.create_directory");
  grant("mate-qa", "process.tests");
  grant("mate-qa", "process.python");

  const started = Date.now();
  const res = engine.start({ prompt: PROMPT, workspace, model });
  if (!res.ok) throw new Error(res.error);
  await engine.wait();
  const detail = engine.detail(res.runId);
  const checks = await independentChecks(sandbox, workspace);
  const checksPass = Object.values(checks).every(Boolean);
  const requirements = detail.run.summary.requirements;
  const failures = events.filter((e) => e.type === "qa.failed").map((e) => String(e.data.detail));
  const result = {
    label,
    ...(scenario && { scenario: scenario.name, initialChecks: initial }),
    runId: res.runId,
    model,
    durationSeconds: Math.round((Date.now() - started) / 1000),
    inputTokens: detail.usage.total.inputTokens,
    outputTokens: detail.usage.total.outputTokens,
    inferenceRequests: detail.usage.total.requests,
    toolCalls: store.toolCount(res.runId),
    correctionAttempts: detail.run.summary.corrections,
    replanningAttempts: Math.max(0, (detail.usage.byAgent["mate-planner"]?.requests ?? 0) - (scenario ? 0 : 1)),
    initialValidationFailure: failures[0] ?? null,
    finalValidationFailure: detail.run.status === "completed" ? null : (failures.at(-1) ?? detail.run.summary.detail),
    requirementCoverage: `${requirements.filter((r) => r.status === "passed").length}/${requirements.length}`,
    unmetRequirements: requirements.filter((r) => r.status !== "passed").map((r) => r.id),
    humanInterventions: interventions,
    status: detail.run.status,
    reason: detail.run.reason,
    detail: detail.run.summary.detail,
    independentChecks: checks,
    falsePositive: detail.run.status === "completed" && !checksPass,
    result: classify(detail.run, interventions, checksPass),
  };
  writeFileSync(join(base, "events.json"), JSON.stringify(events, null, 1));
  console.log(`  [${label}] => ${result.result} (${result.durationSeconds}s, coverage ${result.requirementCoverage})`);
  return result;
}

const report = { series, mode, implementation: version(), model, ollama: await provider.version(), prompt: PROMPT, runs: [] };
const jobs = mode === "correction"
  ? option("only", Object.keys(SCENARIOS).join(",")).split(",").map((id) => [id, SCENARIOS[id]])
  : Array.from({ length: Number(option("runs", 5)) }, (_, i) => [`run-${i + 1}`, null]);
for (const [label, scenario] of jobs) {
  report.runs.push(await one(label, scenario));
  if (version() !== report.implementation) report.invalidated = "the implementation changed during the series";
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const successes = report.runs.filter((r) => r.result.startsWith("SUCCESS")).length;
console.log(`\n${series} · implementation ${report.implementation} · ${successes}/${report.runs.length} succeeded · report: ${join(out, "report.json")}`);
process.exit(0);
