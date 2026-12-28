// Builds the evidence package from what real runs left behind. It only reads, copies, measures and formats: a value
// that was not measured is reported as unavailable, never filled in. Run: node scripts/experiment-evidence.mjs
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, relative } from "node:path";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const ART = join(ROOT, "artifacts");
const OUT = join(ART, "autonomous-experiment");
const DIRS = ["00-executive-summary", "01-environment", "02-baseline-v02", "03-milestone-v03", "04-model-benchmarks", "05-agent-executions", "06-agent-communications", "07-self-healing", "08-generated-projects", "09-mate-expenses", "10-screenshots", "11-test-results", "12-performance", "13-database", "14-architecture", "15-conclusions"];
for (const d of DIRS) mkdirSync(join(OUT, d), { recursive: true });

// ---- privacy: personal paths, addresses and anything that looks like a credential never leave in the clear
export const clean = (s) => String(s)
  .replace(/\/tmp\/claude-\d+\/[^\s"'`)\\]*?scratchpad/g, "<scratch>")
  .replace(/\/tmp\/claude-\d+[^\s"'`)\\]*/g, "<scratch>")
  .replace(/\/home\/[A-Za-z0-9._-]+/g, "~")
  .replace(/[A-Za-z0-9._%+-]+@(?!example\.com)[A-Za-z0-9.-]+\.[a-z]{2,}/g, "<email>")
  .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]{20,})\b/g, "<redacted>");
const write = (path, value) => {
  mkdirSync(dirname(join(OUT, path)), { recursive: true });
  writeFileSync(join(OUT, path), clean(typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`));
};
const read = (path, fallback = null) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback);
const list = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []);
const cell = (v) => (v === null || v === undefined ? "unavailable" : String(typeof v === "object" ? JSON.stringify(v) : v));
const csv = (rows, columns = Object.keys(rows[0] ?? {})) => `${[columns.join(","), ...rows.map((r) => columns.map((c) => `"${cell(r[c]).replaceAll('"', '""')}"`).join(","))].join("\n")}\n`;
const table = (rows, columns = Object.keys(rows[0] ?? {})) => (rows.length ? [`| ${columns.join(" | ")} |`, `|${columns.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${columns.map((c) => cell(r[c]).replaceAll("|", "\\|").replace(/\n/g, " ")).join(" | ")} |`)].join("\n") : "_No data._");
const fence = (text, lang = "") => `\`\`\`\`${lang}\n${String(text).replaceAll("````", "` ` ` `")}\n\`\`\`\``;

// ---- series: every report.json of a real series, plus the MateExpenses attempts
const series = [];
for (const [base, engine] of [[join(ART, "reliability"), "0.2"], [join(OUT, "04-model-benchmarks"), "0.3"], [join(OUT, "08-generated-projects", "series"), "0.3"], [join(OUT, "04b-validation-031"), "0.3.1"]]) {
  for (const entry of list(base)) {
    const report = entry.isDirectory() && read(join(base, entry.name, "report.json"));
    if (report) series.push({ name: entry.name, dir: join(base, entry.name), engine, report });
  }
}
const expenses = list(join(OUT, "09-mate-expenses")).filter((e) => e.isDirectory() && e.name.startsWith("attempt-")).map((e) => ({ name: e.name, dir: join(OUT, "09-mate-expenses", e.name), result: read(join(OUT, "09-mate-expenses", e.name, "result.json")) }));

const runs = [];
for (const s of series) for (const r of s.report.runs) runs.push({ series: s.name, mode: s.report.mode, engine: s.engine, implementation: s.report.implementation, label: r.label, dir: join(s.dir, r.label), report: s.report, r });
for (const e of expenses) if (e.result) runs.push({ series: "mate-expenses", mode: "mate-expenses", engine: "0.3.1-web", implementation: e.result.implementation, label: e.name, dir: e.dir, report: e.result, r: { ...e.result, label: e.name, result: e.result.status === "completed" && !e.result.falsePositive ? "SUCCESS" : "FAILED", durationSeconds: e.result.durationSeconds } });

// Defects found by checking a finished run by hand, recorded with their evidence.
const audited = read(join(ROOT, "docs", "autonomous", "reliability", "benchmark-report.json"))?.postHoc ?? {};
for (const run of runs) if (run.engine === "0.2" && audited[`${run.mode}/${run.label}`]?.falsePositive) run.r = { ...run.r, falsePositive: true, result: "FALSE_POSITIVE" };

// Independent checks re-run with the corrected checker (scripts/rescore.mjs); what was first measured is kept.
for (const run of runs) {
  const again = read(join(dirname(run.dir), "rescore.json"))?.runs.find((x) => x.label === run.label);
  if (!again) continue;
  const success = again.outcome === "TRUE_POSITIVE";
  run.r = { ...run.r, originalResult: run.r.result, outcome: again.outcome, falsePositive: again.outcome === "FALSE_POSITIVE",
    result: success ? (run.r.correctionAttempts ? "SUCCESS_AFTER_CORRECTION" : "SUCCESS_FIRST_ATTEMPT") : again.outcome === "FALSE_POSITIVE" ? "FALSE_POSITIVE" : again.outcome === "FALSE_NEGATIVE" ? "FALSE_NEGATIVE" : run.r.result };
}

// ---- per run
const passed = (run) => /^SUCCESS/.test(run.r.result);
const healing = [];
const database = {};
const agentRows = [];
const summaryRows = [];
const projects = [];

for (const run of runs) {
  const id = `${run.series}__${run.label}`;
  const events = read(join(run.dir, "events.json"), []);
  const transcript = read(join(run.dir, "transcript.json"), []);
  const versions = read(join(run.dir, "file-versions.json"), []);
  const db = read(join(run.dir, "database.json")) ?? { schema: [], rows: {} };
  const detail = read(join(run.dir, "detail.json"), {});
  const stored = db.rows.ai_runs?.[0] ?? null;
  for (const [name, rows] of Object.entries(db.rows)) (database[name] ??= []).push(...rows.map((row) => ({ experiment_run: id, ...row })));
  if (db.schema.length) database.__schema = db.schema;

  const request = (t) => ({ at: t.at, agent: t.agent, model: t.model, params: t.params, prompt: t.messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n"), response: t.response ?? null, error: t.error ?? null, metrics: t.metrics ?? null, durationMs: t.durationMs });
  const full = {
    runId: run.r.runId, series: run.series, label: run.label, startedAt: run.r.startedAt ?? stored?.created_at ?? null, endedAt: run.r.endedAt ?? stored?.ended_at ?? null,
    engine: run.engine, implementation: run.implementation, commit: run.report.commit ?? null, localChanges: run.report.localChanges ?? null,
    model: run.r.model ?? run.report.model, quantization: run.report.quantization ?? null, inference: run.report.inference ?? (stored ? JSON.parse(stored.params_json) : null),
    prompt: stored?.prompt ?? detail.run?.prompt ?? null, contract: detail.contract ?? null, plan: detail.tasks ?? [], events,
    tools: db.rows.ai_tool_executions ?? [], permissions: db.rows.ai_permissions ?? [], permissionLog: db.rows.ai_permission_events ?? [],
    files: db.rows.ai_artifacts ?? [], errors: events.filter((e) => e.type === "qa.failed").map((e) => e.data.detail), corrections: run.r.correctionAttempts ?? run.r.corrections ?? null,
    replans: run.r.replanningAttempts ?? null, checkpoints: (db.rows.ai_checkpoints ?? []).map(({ files_json, ...c }) => c), result: run.r,
  };
  write(`05-agent-executions/${run.series}/${run.label}.json`, full);
  write(`05-agent-executions/${run.series}/${run.label}.md`, [
    `# ${run.series} / ${run.label}`, "",
    table([{ run: full.runId, engine: `${full.engine} (${full.implementation})`, model: full.model, quantization: full.quantization, start: full.startedAt, end: full.endedAt, result: run.r.result, coverage: run.r.requirementCoverage }]),
    "", "## Prompt", fence(full.prompt ?? "unavailable"),
    "", "## Plan", table((full.plan ?? []).map((t) => ({ key: t.key, title: t.title, depends: t.dependsOn.join(" "), files: t.expectedFiles.join(" "), status: t.status, attempts: t.attempts }))),
    "", "## Timeline", table(events.filter((e) => !/^(usage|tool\.(requested|started))/.test(e.type)).map((e) => ({ at: e.timestamp?.slice(11, 19), event: e.type, agent: e.agentId, detail: String(e.data.detail ?? e.data.title ?? e.data.target ?? e.data.error ?? "").slice(0, 160) }))),
    "", `Full data: \`${run.label}.json\`.`, "",
  ].join("\n"));

  // communications
  if (transcript.length) {
    const who = (a) => a.replace("Mate ", "");
    const names = [...new Set(transcript.map((t) => who(t.agent)))];
    const arrows = [];
    let at = 0;
    for (const t of transcript) {
      for (const e of events.filter((e) => ["qa.failed", "qa.passed", "agent.selected", "checkpoint.restored"].includes(e.type) && e.timestamp <= t.at).slice(at)) {
        arrows.push(`  Note over Orchestrator: ${e.type}${e.data.agent ? ` ${e.data.agent}` : ""}`);
        at++;
      }
      arrows.push(`  Orchestrator->>${who(t.agent)}: request ${t.seq}`, `  ${who(t.agent)}-->>Orchestrator: ${t.error ? "error" : `${t.metrics?.outputTokens ?? "?"} tokens`}`);
    }
    write(`06-agent-communications/${id}.md`, [
      `# Agent communications — ${run.series} / ${run.label}`, "",
      "All coordination goes through the orchestrator (trusted code, no model). Below: the sanitized effective prompts and the public answers, verbatim.", "",
      fence(["sequenceDiagram", "  participant Orchestrator", ...names.map((n) => `  participant ${n}`), ...arrows.slice(0, 160)].join("\n"), "mermaid").replaceAll("````", "```"), "",
      ...transcript.map(request).flatMap((m, i) => [`## ${i + 1}. ${m.agent} — ${m.at}`, "", `${m.model} · ${m.durationMs} ms · in ${m.metrics?.inputTokens ?? "?"} / out ${m.metrics?.outputTokens ?? "?"} tokens`, "", "### Effective prompt", fence(m.prompt), "", "### Answer", fence(m.response ?? m.error ?? "none"), ""]),
    ].join("\n"));
  }

  // self-healing: each validation failure and what happened until the next validation
  const failures = events.filter((e) => e.type === "qa.failed");
  for (const [i, failure] of failures.entries()) {
    const verdict = events.find((e) => e.seq > failure.seq && /^qa\./.test(e.type));
    const changed = versions.filter((v) => v.seq > failure.seq && (!verdict || v.seq < verdict.seq));
    if (!changed.length) continue;
    const between = transcript.filter((t) => t.at >= failure.timestamp && (!verdict || t.at <= verdict.timestamp));
    const healed = verdict ? verdict.type === "qa.passed" || String(verdict.data.detail).split("\n")[0] !== String(failure.data.detail).split("\n")[0] : false;
    healing.push({
      run: id, n: i + 1, engine: run.engine, model: full.model, healed,
      error: String(failure.data.detail), detectedBy: failure.agentId ?? "mate-qa",
      diagnosedBy: between.some((t) => t.agent === "Mate Debugger") ? "mate-debugger" : "deterministic gates",
      diagnosis: between.find((t) => t.agent === "Mate Debugger")?.response ?? null,
      instruction: between.find((t) => t.agent !== "Mate Debugger")?.messages.at(-1)?.content ?? null,
      files: changed.map((v) => ({ path: v.path, agent: v.agent, before: versions.filter((x) => x.path === v.path && x.seq < v.seq).at(-1)?.content ?? null, after: v.content })),
      after: verdict ? `${verdict.type}: ${verdict.data.detail ?? ""}` : "the run ended before another validation",
      seconds: verdict ? Math.round((Date.parse(verdict.timestamp) - Date.parse(failure.timestamp)) / 1000) : null,
      inputTokens: between.reduce((n, t) => n + (t.metrics?.inputTokens ?? 0), 0), outputTokens: between.reduce((n, t) => n + (t.metrics?.outputTokens ?? 0), 0), attempts: between.length,
    });
  }

  // performance
  const usage = db.rows.ai_usage ?? [];
  const sum = (k, rows = usage) => (rows.length ? rows.reduce((n, u) => n + (u[k] ?? 0), 0) : null);
  summaryRows.push({
    series: run.series, run: run.label, runId: run.r.runId, engine: run.engine, model: full.model, result: run.r.result, success: passed(run), originalResult: run.r.originalResult ?? run.r.result,
    outcome: run.r.outcome ?? null, completed: run.r.status === undefined ? undefined : run.r.status === "completed", verified: run.r.independentChecks ? Object.values(run.r.independentChecks).every(Boolean) : run.r.acceptance ? run.r.acceptance.failed === 0 : run.r.status === undefined ? undefined : false,
    firstAttempt: run.r.result === "SUCCESS_FIRST_ATTEMPT", selfHealed: run.r.result === "SUCCESS_AFTER_CORRECTION", falsePositive: run.r.falsePositive ?? false,
    corrections: full.corrections, replans: full.replans, debugger: run.r.debuggerInterventions ?? null, regressionsRestored: run.r.regressionsRestored ?? null,
    inputTokens: run.r.inputTokens ?? sum("input_tokens"), outputTokens: run.r.outputTokens ?? sum("output_tokens"), inferences: run.r.inferenceRequests ?? (usage.length || null), toolCalls: run.r.toolCalls ?? null,
    durationSeconds: run.r.durationSeconds, tokensPerSecond: run.r.tokensPerSecond ?? null,
    avgTtftMs: usage.length ? Math.round(sum("ttft_ms") / usage.length) : null, modelLoadMs: usage.length ? Math.max(...usage.map((u) => u.load_ms ?? 0)) : null,
    cpuAvg: run.r.resources?.cpuPercent?.average ?? null, cpuMax: run.r.resources?.cpuPercent?.max ?? null, ramAvgMb: run.r.resources?.ramUsedMb?.average ?? null, ramMaxMb: run.r.resources?.ramUsedMb?.max ?? null, swapMaxMb: run.r.resources?.swapUsedMb?.max ?? null,
    coverage: run.r.requirementCoverage ?? null, humanInterventions: run.r.humanInterventions ?? null,
  });
  for (const agent of [...new Set(usage.map((u) => u.agent_id))]) {
    const rows = usage.filter((u) => u.agent_id === agent);
    agentRows.push({ series: run.series, run: run.label, agent, inferences: rows.length, inputTokens: sum("input_tokens", rows), outputTokens: sum("output_tokens", rows), totalMs: sum("total_ms", rows) });
  }

  // generated project
  const workspace = run.r.project && run.mode === "mate-expenses" ? run.r.project : ["project", join("parent", "calculator")].map((p) => join(run.dir, p)).find(existsSync) ?? stored?.workspace_path;
  if (workspace && existsSync(workspace) && run.mode !== "correction") {
    const dest = join(OUT, "08-generated-projects", id);
    rmSync(dest, { recursive: true, force: true });
    cpSync(workspace, join(dest, "source"), { recursive: true, filter: (p) => !/(^|\/)(\.git|__pycache__|node_modules|\.env[^/]*|data)$/.test(p) && !/\.(db|sqlite3?)$/.test(p) });
    write(`08-generated-projects/${id}/EVIDENCE.md`, [
      `# ${id}`, "", `Status: **${run.r.result}** · model ${full.model} · engine ${full.implementation} · run ${full.runId}`, "",
      "## Prompt", fence(full.prompt ?? "unavailable"), "", "## Requirements and compliance", table((detail.run?.summary?.requirements ?? []).map((r) => ({ id: r.id, requirement: r.description, status: r.status }))), "",
      "## Independent checks", fence(JSON.stringify(run.r.independentChecks ?? run.r.acceptance ?? "unavailable", null, 2), "json"), "",
      "## Authorship (local agents)", table(versions.map((v) => ({ seq: v.seq, at: v.at, agent: v.agent, file: v.path, bytes: v.content.length }))), "",
      "## Reproduce", fence(run.mode === "mate-expenses" ? `node scripts/e2e-mate-expenses.mjs --model ${full.model}` : `node scripts/e2e-reliability.mjs ${run.mode} --model ${full.model}`, "bash"), "",
    ].join("\n"));
    projects.push({ id, result: run.r.result, model: full.model, project: run.r.project ?? run.series, functional: passed(run) && !run.r.falsePositive });
  }
}

// ---- self-healing case studies
const diff = (before, after) => {
  if (before === null) return "(new file, or the previous content was not recorded)";
  const tmp = mkdtempSync(join(tmpdir(), "diff-"));
  writeFileSync(join(tmp, "before"), before);
  writeFileSync(join(tmp, "after"), after);
  try {
    execFileSync("diff", ["-u", "before", "after"], { cwd: tmp });
    return "(no change)";
  } catch (e) {
    return String(e.stdout).slice(0, 6000);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};
write("07-self-healing/self-healing-cases.json", healing);
write("07-self-healing/self-healing-case-studies.md", [
  "# Self-healing case studies", "",
  `${healing.length} correction rounds recorded; ${healing.filter((h) => h.healed).length} removed the error they targeted. "Removed" means the next validation no longer reported that first error; it does not by itself mean the run succeeded. Failed rounds are included.`, "",
  "Older series without recorded file versions (engine 0.2 baseline) do not appear here.", "",
  ...healing.flatMap((h, i) => [
    `## Case ${i + 1} — ${h.run} — ${h.healed ? "error removed" : "NOT fixed"}`, "",
    table([{ model: h.model, detectedBy: h.detectedBy, diagnosedBy: h.diagnosedBy, seconds: h.seconds, inputTokens: h.inputTokens, outputTokens: h.outputTokens, inferences: h.attempts }]),
    "", "**Error (real validation result)**", fence(h.error), ...(h.diagnosis ? ["**Diagnosis**", fence(h.diagnosis)] : []), "**Instruction sent**", fence((h.instruction ?? "unavailable").slice(0, 3000)),
    ...h.files.flatMap((f) => [`**${f.path}** (${f.agent}) — diff`, fence(diff(f.before, f.after), "diff")]), "**Next validation**", fence(h.after), "",
  ]),
].join("\n"));

// ---- performance, database, environment
const comparison = [...new Set(summaryRows.filter((r) => /^benchmark/.test(r.series)).map((r) => r.series))].map((name) => {
  const rows = summaryRows.filter((r) => r.series === name);
  const avg = (k) => (rows.every((r) => r[k] === null) ? null : Math.round((rows.reduce((n, r) => n + (r[k] ?? 0), 0) / rows.length) * 10) / 10);
  const count = (k) => `${rows.filter((r) => r[k]).length}/${rows.length}`;
  return { series: name, engine: rows[0].engine, model: rows[0].model, success: count("success"), firstAttempt: count("firstAttempt"), selfHealing: count("selfHealed"), falsePositives: count("falsePositive"), corrections: avg("corrections"), replans: avg("replans"), inputTokens: avg("inputTokens"), outputTokens: avg("outputTokens"), durationSeconds: avg("durationSeconds"), tokensPerSecond: avg("tokensPerSecond"), humanInterventions: avg("humanInterventions") };
});
const verdictOf = (r) => r.outcome ?? (r.completed === undefined ? null : r.completed ? (r.verified ? "TRUE_POSITIVE" : "FALSE_POSITIVE") : r.verified ? "FALSE_NEGATIVE" : "TRUE_NEGATIVE");
const confusion = [...new Set(summaryRows.map((r) => `${r.engine}|${r.model}`))].map((key) => {
  const [engine, model] = key.split("|");
  const rows = summaryRows.filter((r) => r.engine === engine && r.model === model && verdictOf(r));
  const n = (v) => rows.filter((r) => verdictOf(r) === v).length;
  const events = (database.ai_run_events ?? []).filter((e) => rows.some((r) => e.experiment_run === `${r.series}__${r.run}`));
  const count = (type, test = () => true) => events.filter((e) => e.type === type && test(JSON.parse(e.data_json))).length;
  return { engine, model, evaluated: rows.length, truePositives: n("TRUE_POSITIVE"), trueNegatives: n("TRUE_NEGATIVE"), falsePositives: n("FALSE_POSITIVE"), falseNegatives: n("FALSE_NEGATIVE"),
    validationAccuracy: rows.length ? `${Math.round((100 * (n("TRUE_POSITIVE") + n("TRUE_NEGATIVE"))) / rows.length)}%` : null,
    autonomousCompletion: rows.length ? `${n("TRUE_POSITIVE")}/${rows.length}` : null,
    invalidExpectations: engine === "0.2" || engine === "0.3" ? null : count("expectation.rejected"), correctionsPrevented: engine === "0.2" || engine === "0.3" ? null : count("expectation.rejected", (d) => d.observed !== undefined || d.outcome === "dismissed"),
    regressionsRestored: count("checkpoint.restored"), replans: rows.reduce((a, r) => a + (r.replans ?? 0), 0), successfulReplans: rows.filter((r) => r.replans && verdictOf(r) === "TRUE_POSITIVE").length, humanInterventions: rows.reduce((a, r) => a + (r.humanInterventions ?? 0), 0) };
});
write("12-performance/confusion-matrix.csv", csv(confusion));
write("12-performance/confusion-matrix.md", `# Confusion matrix\n\nPositive = the engine declared the run completed; the truth is the independent check. Regression recovery counts restored checkpoints.\n\n${table(confusion)}\n`);
write("12-performance/performance.json", { measured: "wall time, tokens, TTFT, load time (from Ollama); CPU/RAM/swap sampled every 3 s for the whole machine", estimated: "tokens only where Ollama did not report them (see ai_usage.estimated_*)", unavailable: "anything shown as unavailable", runs: summaryRows });
write("12-performance/performance.csv", csv(summaryRows));
write("12-performance/model-comparison.csv", csv(comparison));
write("12-performance/agent-performance.csv", csv(agentRows));
write("12-performance/project-results.csv", csv(projects));
write("04-model-benchmarks/model-comparison.md", `# Model comparison\n\n${table(comparison)}\n`);
const { __schema = [], ...tables } = database;
write("13-database/schema.sql", `${__schema.join(";\n\n")};\n`);
for (const [name, rows] of Object.entries(tables)) {
  if (!rows.length) continue;
  write(`13-database/${name}.json`, rows);
  write(`13-database/${name}.csv`, csv(rows));
}
write("13-database/README.md", `# Experiment records\n\nRows from the dedicated databases created for each experiment run; no user database is included.\n\n${table(Object.entries(tables).map(([name, rows]) => ({ table: name, rows: rows.length })))}\n\nRelations: ai_tasks, ai_messages, ai_usage, ai_run_events, ai_artifacts, ai_contracts, ai_progress, ai_memory and ai_checkpoints reference ai_runs; ai_task_attempts references ai_tasks.\n`);
write("01-environment/environment.json", { platform: process.platform, node: process.version, cpu: cpus()[0].model, threads: cpus().length, ramGb: Math.round(totalmem() / 2 ** 30), ollama: series.find((s) => s.report.ollama)?.report.ollama ?? "unavailable", models: [...new Set(summaryRows.map((r) => r.model))], generatedAt: new Date().toISOString() });
for (const s of series) if (s.engine === "0.2") for (const f of ["report.json"]) write(`02-baseline-v02/${s.name}.json`, read(join(s.dir, f)));
for (const s of series) if (s.engine.startsWith("0.3")) write(`03-milestone-v03/${s.engine}/${s.name}.json`, s.report);
if (existsSync(join(ROOT, "docs/autonomous"))) cpSync(join(ROOT, "docs/autonomous"), join(OUT, "14-architecture"), { recursive: true });
for (const f of list(join(OUT, "14-architecture")).length ? readdirSync(join(OUT, "14-architecture"), { recursive: true }) : []) {
  const p = join(OUT, "14-architecture", f);
  if (statSync(p).isFile() && /\.(md|json|csv)$/.test(p)) writeFileSync(p, clean(readFileSync(p, "utf8")));
}

// ---- screenshots
const shots = [];
rmSync(join(OUT, "10-screenshots"), { recursive: true, force: true });
mkdirSync(join(OUT, "10-screenshots"));
const walk = (dir) => list(dir).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.png$/.test(e.name) ? [join(dir, e.name)] : []));
for (const p of [...walk(join(ART, "baseline-0.2-ui")), ...walk(join(ART, "screenshots", "autonomous-real-runs")), ...walk(join(ART, "autonomous-ui-031")), ...walk(join(OUT, "09-mate-expenses"))]) {
  const name = relative(ART, p).replace(/[/\\]/g, "__");
  cpSync(p, join(OUT, "10-screenshots", name));
  shots.push(name);
}

// ---- dashboard: one offline file; every value is set as text, never as HTML
const texts = read(join(OUT, "15-conclusions", "conclusions.json"), { conclusions: [] });
const errors = Object.entries(database.ai_run_events?.filter((e) => e.type === "qa.failed").reduce((m, e) => {
  const key = clean(String(JSON.parse(e.data_json).detail ?? "").split("\n")[0].replace(/\d+/g, "N")).slice(0, 140);
  m[key] = (m[key] ?? 0) + 1;
  return m;
}, {}) ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([error, times]) => ({ error, times }));
const data = { generatedAt: new Date().toISOString(), runs: summaryRows, comparison, confusion, agents: agentRows, projects, errors, shots,
  healing: healing.map((h) => ({ run: h.run, healed: h.healed, diagnosedBy: h.diagnosedBy, error: h.error.split("\n")[0].slice(0, 200), seconds: h.seconds })),
  expenses: expenses.map((e) => e.result && { attempt: e.name, status: e.result.status, coverage: e.result.requirementCoverage, acceptance: e.result.acceptance, files: e.result.files, lines: e.result.linesOfCode, seconds: e.result.durationSeconds, falsePositive: e.result.falsePositive }).filter(Boolean),
  timeline: summaryRows.length ? runs.map((x) => ({ series: x.series, run: x.label, start: x.r.startedAt ?? null, seconds: x.r.durationSeconds, result: x.r.result })) : [], conclusions: texts.conclusions };
const json = clean(JSON.stringify(data)).replaceAll("<", "\\u003c");
write("index.html", "");
writeFileSync(join(OUT, "index.html"), `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' file:">
<title>MateIDE — Experimento autónomo</title><style>
body{font:14px system-ui,sans-serif;margin:0;background:#10151c;color:#dbe4ee}main{max-width:1200px;margin:auto;padding:24px}h1,h2{font-weight:600}h2{margin-top:36px;border-bottom:1px solid #2a3644;padding-bottom:6px}
table{border-collapse:collapse;width:100%;margin:8px 0}th,td{border:1px solid #2a3644;padding:4px 8px;text-align:left;vertical-align:top}th{cursor:pointer;background:#18212c}.wrap{overflow-x:auto}
input{background:#18212c;color:inherit;border:1px solid #2a3644;border-radius:4px;padding:6px;width:260px}.cards{display:flex;flex-wrap:wrap;gap:12px}.card{background:#18212c;border-radius:8px;padding:12px 18px}.card b{display:block;font-size:24px}
.bar{display:flex;align-items:center;gap:8px;margin:3px 0}.bar span{width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bar i{display:block;height:12px;background:#3fa9c9;border-radius:3px}
.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}.gallery img{width:100%;border:1px solid #2a3644;border-radius:6px}figcaption{font-size:11px;word-break:break-all}
</style></head><body><main id="m"></main><script>
const D=${json};
const m=document.getElementById("m");
const el=(tag,text,parent=m,cls)=>{const e=document.createElement(tag);if(text!==null&&text!==undefined)e.textContent=text;if(cls)e.className=cls;parent.appendChild(e);return e};
const show=v=>v===null||v===undefined?"no disponible":typeof v==="object"?JSON.stringify(v):v===true?"sí":v===false?"no":String(v);
function table(title,rows){el("h2",title);if(!rows.length){el("p","Sin datos.");return}const cols=Object.keys(rows[0]);const f=el("input",null);f.placeholder="Filtrar…";const w=el("div",null,m,"wrap");const t=el("table",null,w);const h=el("tr",null,el("thead",null,t));const b=el("tbody",null,t);let order=[...rows],asc=true;
const draw=()=>{b.textContent="";const q=f.value.toLowerCase();for(const r of order){if(q&&!cols.some(c=>show(r[c]).toLowerCase().includes(q)))continue;const tr=el("tr",null,b);for(const c of cols)el("td",show(r[c]),tr)}};
for(const c of cols)el("th",c,h).onclick=()=>{asc=!asc;order.sort((x,y)=>(typeof x[c]==="number"&&typeof y[c]==="number"?x[c]-y[c]:show(x[c]).localeCompare(show(y[c])))*(asc?1:-1));draw()};f.oninput=draw;draw()}
function bars(title,items){el("h2",title);const max=Math.max(1,...items.map(i=>i[1]||0));if(!items.length)el("p","Sin datos.");for(const [label,v] of items){const d=el("div",null,m,"bar");el("span",label,d).title=label;el("i",null,d).style.width=(320*(v||0)/max)+"px";el("em",show(v),d)}}
el("h1","MateIDE — Experimento de desarrollo autónomo");el("p","Generado "+D.generatedAt+". Los valores que no se midieron figuran como no disponibles.");
const pct=(a,b)=>b?Math.round(100*a/b)+"%":"no disponible";const R=D.runs,fail=R.filter(r=>!r.success);
const cards=el("div",null,m,"cards");for(const [k,v] of [["Ejecuciones",R.length],["Éxito",pct(R.filter(r=>r.success).length,R.length)],["Autocorrección (rondas)",pct(D.healing.filter(h=>h.healed).length,D.healing.length)],["Falsos positivos",R.filter(r=>r.falsePositive).length],["Tokens",R.reduce((n,r)=>n+(r.inputTokens||0)+(r.outputTokens||0),0)],["Horas de ejecución",(R.reduce((n,r)=>n+(r.durationSeconds||0),0)/3600).toFixed(1)],["Intervenciones humanas",R.reduce((n,r)=>n+(r.humanInterventions||0),0)]]){const c=el("div",null,cards,"card");el("b",v,c);el("span",k,c)}
el("h2","Conclusiones");if(!D.conclusions.length)el("p","Pendientes.");const ul=el("ul",null);for(const c of D.conclusions)el("li",c,ul);
table("Comparación de modelos y versiones del motor",D.comparison);table("Matriz de confusión y confiabilidad de la validación",D.confusion);
bars("Éxito por serie (%)",[...new Set(R.map(r=>r.series))].map(s=>{const x=R.filter(r=>r.series===s);return [s,Math.round(100*x.filter(r=>r.success).length/x.length)]}));
bars("Duración por ejecución (s)",R.map(r=>[r.series+" / "+r.run,r.durationSeconds]));
bars("Tokens por ejecución",R.map(r=>[r.series+" / "+r.run,(r.inputTokens||0)+(r.outputTokens||0)]));
const ag={};for(const a of D.agents){const x=ag[a.agent]??={agent:a.agent,inferences:0,inputTokens:0,outputTokens:0,seconds:0};x.inferences+=a.inferences;x.inputTokens+=a.inputTokens||0;x.outputTokens+=a.outputTokens||0;x.seconds+=Math.round((a.totalMs||0)/1000)}
table("Rendimiento por agente",Object.values(ag));table("Ejecuciones",R);table("Línea de tiempo",D.timeline);table("Errores comunes",D.errors);table("Proyectos generados",D.projects);table("Correcciones",D.healing);table("MateExpenses",D.expenses);
el("h2","Capturas");const g=el("div",null,m,"gallery");for(const s of D.shots){const fg=el("figure",null,g);const a=el("a",null,fg);a.href="10-screenshots/"+encodeURIComponent(s);const i=el("img",null,a);i.src=a.href;i.loading="lazy";i.alt=s;el("figcaption",s,fg)}
</script></body></html>
`);

// ---- packages
const zip = (name, sources, keep = () => true) => {
  const target = join(ART, name);
  rmSync(target, { force: true });
  const files = sources.flatMap((s) => {
    const all = (p) => (!existsSync(p) ? [] : statSync(p).isDirectory() ? readdirSync(p).flatMap((f) => all(join(p, f))) : [p]);
    return all(s.path).map((p) => [p, join(s.as, relative(s.path, p))]);
  }).filter(([p, as]) => !/(^|\/)(\.git|__pycache__|node_modules)(\/|$)|(^|\/)\.env|\.(sqlite3?|db|sqlite-wal|sqlite-shm)$/.test(as) && keep(as));
  execFileSync("python3", ["-I", "-c", "import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nfor p,a in json.load(sys.stdin): z.write(p,a)\nz.close()\nassert zipfile.ZipFile(sys.argv[1]).testzip() is None", target], { input: JSON.stringify(files) });
  return { zip: target, files: files.length, mb: Math.round(statSync(target).size / 1e5) / 10 };
};
const whole = [{ path: OUT, as: "autonomous-experiment" }];
const packages = [
  // Raw run folders hold the same data as 05/06 before sanitizing: they stay out.
  zip("mateide-full-evidence.zip", whole, (as) => !/\/(04-model-benchmarks|04b-validation-031|08-generated-projects\/series|09-mate-expenses)\/[^/]+\/.*(transcript|events|database|detail|file-versions)\.json$|\/data\/|\/(04-model-benchmarks|04b-validation-031|08-generated-projects\/series)\/[^/]+\/[^/]+\/(project|parent)\//.test(as)),
  zip("mateide-analysis-report.zip", whole, (as) => /^autonomous-experiment\/(index\.html|PROGRESS\.md|FINAL-REPORT\.md|04b-validation-031\/[^/]+\/(report|rescore)\.json$|00-|01-|02-|03-|07-|12-|14-|15-|04-model-benchmarks\/[^/]+\.(md|json)$|05-.*\.md$|13-database\/(schema\.sql|README\.md|ai_(runs|memory|usage)\.csv))/.test(as)),
  zip("mateide-generated-projects.zip", [{ path: join(OUT, "08-generated-projects"), as: "generated-projects" }], (as) => !/^generated-projects\/series\//.test(as)),
  zip("mateide-screenshots.zip", [{ path: join(OUT, "10-screenshots"), as: "screenshots" }]),
];
const finished = expenses.filter((e) => e.result).at(-1);
if (finished && existsSync(finished.result.project)) packages.push(zip("mate-expenses.zip", [{ path: finished.result.project, as: basename(finished.result.project) }, { path: join(finished.dir, "result.json"), as: "evidence/result.json" }, { path: join(finished.dir, "acceptance"), as: "evidence/acceptance" }]));
console.log(`runs ${runs.length}, healing rounds ${healing.length}, screenshots ${shots.length}, projects ${projects.length}`);
for (const p of packages) console.log(`${p.zip}  ${p.files} files  ${p.mb} MB`);
