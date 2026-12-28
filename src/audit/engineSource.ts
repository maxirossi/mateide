// The same audit for a run of MateIDE's own loop (Ollama or Claude Code as provider), from what its engine stored.
import { basename } from "node:path";
import type { RunDetail } from "../autonomous/types.ts";
import { emptyBuckets } from "../main/usage.ts";
import { readProject } from "./code.ts";
import { sumTokens, type AuditData, type Event, type Invocation, type Phase } from "./model.ts";

const PHASE: [RegExp, Phase][] = [[/review|validator/, "review"], [/planner|architect/, "planning"], [/qa|test/, "testing"], [/debugger/, "correction"], [/document/, "documentation"]];

export function collectEngine(detail: RunDetail, now = Date.now()): AuditData {
  const { run, events: stored, usage } = detail;
  const at = (s: string) => Date.parse(s) || 0;
  const start = at(stored[0]?.timestamp ?? "");
  const end = at(stored.at(-1)?.timestamp ?? "");
  const invocations: Invocation[] = [];
  const counter = new Map<string, number>();
  for (const e of stored) {
    if (e.type !== "agent.started" || !e.agentId) continue;
    const n = (counter.get(e.agentId) ?? 0) + 1;
    counter.set(e.agentId, n);
    const done = stored.find((x) => x.seq > e.seq && x.type === "agent.completed" && x.agentId === e.agentId);
    invocations.push({
      id: `${e.agentId}/invocation-${String(n).padStart(3, "0")}`, agent: e.agentId, n, agentId: e.attemptId, model: String(e.data.model ?? run.model), phase: PHASE.find(([re]) => re.test(e.agentId!))?.[1] ?? "development",
      objective: detail.tasks.find((t) => t.id === e.taskId)?.title ?? "—", instruction: "", report: done ? String(done.data.valid ? "Respuesta aceptada" : done.data.error ?? "") : "", systemPrompt: null,
      status: done ? "COMPLETED" : "UNKNOWN", startedAt: at(e.timestamp), endedAt: done ? at(done.timestamp) : null, activeMs: done ? at(done.timestamp) - at(e.timestamp) : 0,
      tokens: emptyBuckets(), tools: {}, filesRead: [], filesWritten: [], testRuns: [], errors: 0,
    });
  }
  // The engine totals tokens by agent, not by call: they are shown on the first invocation of each.
  for (const [agent, u] of Object.entries(usage.byAgent)) {
    const first = invocations.find((i) => i.agent === agent);
    if (first) Object.assign(first.tokens, { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0 });
  }
  const tokens = { ...emptyBuckets(), input: usage.total.inputTokens, output: usage.total.outputTokens, cacheRead: usage.total.cacheReadTokens ?? 0 };
  const code = readProject(run.workspacePath);
  const events: Event[] = stored.map((e) => ({ at: at(e.timestamp), actor: e.agentId ?? "mateide", type: e.type, summary: Object.entries(e.data).map(([k, v]) => `${k}=${String(v).slice(0, 80)}`).join(" "), confidence: "VERIFIED" }));
  return {
    generatedAt: new Date(now).toISOString(), project: basename(run.workspacePath), root: run.workspacePath, runId: run.id, provider: run.provider ?? "ollama", model: run.model, state: run.status,
    startedAt: start, endedAt: end, durationMs: end - start, prompts: [{ at: start, text: run.prompt }], plan: detail.tasks.map((t) => `- [${t.status === "passed" ? "x" : " "}] ${t.title}`).join("\n"),
    agentsAvailable: [], agentsSelected: [], invocations, coordinator: { tokens: emptyBuckets(), tools: {}, writes: [], messages: [] }, tokens, events,
    toolUses: stored.filter((e) => /^(tool\.(completed|failed)|execution\.tool_completed)$/.test(e.type)).map((e) => ({ at: at(e.timestamp), by: e.agentId ?? "mateide", invocation: null, tool: String(e.data.tool ?? ""), target: String(e.data.target ?? ""), failed: e.type === "tool.failed", output: String(e.data.output ?? e.data.error ?? "") })),
    tests: run.summary ? [{ at: end, by: "mateide", runner: "engine", total: run.summary.testsRun, passed: run.summary.testsPassed }] : [],
    files: code.files.map((f) => ({ path: f.path, bytes: f.bytes, lines: f.lines, language: f.language, origin: f.bornAt < start - 1000 ? "preexisting" : "created", authors: [], confidence: "UNKNOWN" })),
    incidents: stored.filter((e) => /failed|blocked|denied/.test(e.type)).map((e, k) => ({ id: `INC-${k + 1}`, category: e.type, severity: "sin informar", title: `${e.type} ${String(e.data.reason ?? e.data.detail ?? "").slice(0, 80)}`, detectedBy: e.agentId ?? "mateide", introducedBy: "UNKNOWN", assignedTo: "UNKNOWN", files: [], requirement: "UNKNOWN", detectedAt: at(e.timestamp), resolvedAt: null, rootCause: "UNKNOWN", evidence: JSON.stringify(e.data), correction: "", previousAttempts: "UNKNOWN", validation: "", status: "DETECTED", confidence: "VERIFIED" })),
    requirements: (run.summary?.requirements ?? []).map((r) => ({ id: r.id, text: r.description, origin: "contrato del motor", assignedTo: "UNKNOWN", files: [], tests: [], evidence: "gates del motor", status: r.status === "passed" ? "IMPLEMENTED_AND_VERIFIED" : r.status === "failed" ? "NOT_IMPLEMENTED" : "UNKNOWN", confidence: "VERIFIED" })),
    metrics: [{ name: "Tokens totales", value: String(sumTokens(tokens)), formula: "input + output + cache read", numerator: "-", denominator: "-", source: "uso guardado por el motor" }],
    diffs: [], dependencies: code.dependencies, findings: code.findings, interventions: [], screenshots: [], notes: {}, limits: ["El motor guarda resúmenes de actividad, no los prompts ni las respuestas completas."],
  };
}
