// Rebuilds a Claude Code run from its transcripts, the hook state, the plan and the project. Deterministic: it reads
// records, never runs the project or a model, and leaves UNKNOWN what the records do not say.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { analyzeSession, readJsonl, testRuns, type AgentRun } from "../lifecycle/analyze.ts";
import { describe } from "../lifecycle/manager.ts";
import { addBuckets, emptyBuckets, responsesOf } from "../main/usage.ts";
import { readProject } from "./code.ts";
import { unifiedDiff } from "./diff.ts";
import { sumTokens, type Annotations, type AuditData, type Diff, type Event, type FileInfo, type Incident, type Invocation, type Metric, type Phase, type Requirement, type ToolUse } from "./model.ts";

type Json = Record<string, any>;
const REVIEW = /review|validator|qa|audit/i;
const time = (o: Json) => Date.parse(o.timestamp ?? "") || 0;
const text = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n") : "");
const oneLine = (s: unknown, n = 240) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

interface Raw { lines: Json[]; by: string; invocation: (at: number) => string | null }

/** Tool calls with the start and end of what came back. Images are collected apart. */
function toolUses(raw: Raw, root: string, shots: AuditData["screenshots"]): { uses: ToolUse[]; inputs: Map<string, Json> } {
  const open = new Map<string, ToolUse>();
  const inputs = new Map<string, Json>();
  const uses: ToolUse[] = [];
  const short = (p: unknown) => String(p ?? "").replace(`${root}/`, "");
  for (const o of raw.lines) {
    for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
      if (o.type === "assistant" && b?.type === "tool_use") {
        const i: Json = b.input ?? {};
        const use = { at: time(o), by: raw.by, invocation: raw.invocation(time(o)), tool: String(b.name), target: oneLine(short(i.file_path ?? i.description ?? i.command ?? i.pattern ?? i.url ?? i.to ?? i.subagent_type), 160), failed: false, output: "" };
        uses.push(use);
        open.set(String(b.id), use);
        inputs.set(String(b.id), i);
      } else if (o.type === "user" && b?.type === "tool_result") {
        const use = open.get(String(b.tool_use_id));
        if (!use) continue;
        use.failed = b.is_error === true;
        const out = text(b.content);
        use.output = out.length > 900 ? `${out.slice(0, 300)}\n…\n${out.slice(-600)}` : out;
        for (const c of Array.isArray(b.content) ? b.content : []) {
          if (c?.type === "image" && c.source?.data && shots.length < 24) shots.push({ name: `${String(shots.length + 1).padStart(2, "0")}-${raw.by}`, at: time(o), by: raw.by, base64: c.source.data, type: String(c.source.media_type).includes("png") ? "png" : "jpg" });
        }
      }
    }
  }
  return { uses, inputs };
}

/** What a file held the last time it was fully read or written before `limit`. */
function snapshotBefore(all: Json[][], file: string, limit: number): { content: string; source: string } | null {
  let best: { at: number; content: string; source: string } | null = null;
  for (const lines of all) {
    const calls = new Map<string, Json>();
    for (const o of lines) {
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b?.type === "tool_use" && b.input?.file_path === file) calls.set(String(b.id), b);
        const call = b?.type === "tool_result" ? calls.get(String(b.tool_use_id)) : undefined;
        if (!call || b.is_error || time(o) >= limit || (best && time(o) < best.at)) continue;
        if (call.name === "Write") best = { at: time(o), content: String(call.input.content), source: "Write" };
        else if (call.name === "Read" && !call.input.offset && !call.input.limit) {
          const body = text(b.content).split("\n<system-reminder>")[0].replace(/^ *\d+(\t|→)/gm, "");
          best = { at: time(o), content: body.endsWith("\n") ? body : `${body}\n`, source: "Read" };
        }
      }
    }
  }
  return best;
}

/** Findings a reviewer numbered in its report (**F1 (medium, …). Title.**), and whether a later report closed them. */
function reviewFindings(invocations: Invocation[]): { code: string; severity: string; header: string; title: string; body: string; by: Invocation; closed: Invocation | null }[] {
  const reviews = invocations.filter((i) => i.phase === "review" && i.report);
  const out: ReturnType<typeof reviewFindings> = [];
  for (const r of reviews) {
    for (const m of r.report.matchAll(/\*\*([A-Z]\d+) \(([^)\n]*)\)\.?\s*([^*\n]*?)\*\*([\s\S]*?)(?=\n\s*\*\*[A-Z]\d+|\n\s*#{2,3} |$)/g)) {
      if (out.some((f) => f.code === m[1])) continue;
      const closed = reviews.find((x) => x.startedAt > r.startedAt && new RegExp(`\\b${m[1]}\\b[^\\n]*\\bclosed\\b(?![^\\n]*except)`, "i").test(x.report)) ?? null;
      out.push({ code: m[1], severity: /^(critical|high|medium|low)\b/i.exec(m[2].trim())?.[1] ?? "sin informar", header: m[2], title: m[3] || m[2], body: m[4].trim(), by: r, closed });
    }
  }
  return out;
}

export function collectClaude(root: string, sessionId: string, dir: string, notes: Annotations = {}, now = Date.now()): AuditData | null {
  const a = analyzeSession(dir, sessionId);
  if (!a) return null;
  const main = readJsonl(join(dir, `${sessionId}.jsonl`)).filter((o) => !o.isSidechain);
  const subDir = join(dir, sessionId, "subagents");
  const subs = new Map<string, Json[]>();
  if (existsSync(subDir)) {
    for (const f of readdirSync(subDir).filter((x) => x.endsWith(".meta.json"))) {
      try {
        subs.set(String(JSON.parse(readFileSync(join(subDir, f), "utf8")).toolUseId), readJsonl(join(subDir, f.replace(".meta.json", ".jsonl"))));
      } catch {
        /* unreadable agent: it stays without detail */
      }
    }
  }
  const w = describe(root, a, now);
  const screenshots: AuditData["screenshots"] = [];
  const firstReviewEnd = Math.min(...a.agents.filter((x) => REVIEW.test(x.type) && x.spans.length).map((x) => x.spans[0][1]), Infinity);
  // By the id of the call, so a message that was denied, refused or queued never shifts the ones after it.
  const sent = new Map(a.messages.map((m) => [m.id, m.text]));
  const reports: { at: number; from: string; text: string }[] = [];
  for (const o of main) {
    const body = o.type === "user" ? text(o.message?.content) : "";
    const hand = /<agent-message from="(\w+)">/.exec(body);
    if (hand) reports.push({ at: time(o), from: hand[1], text: body.slice(body.indexOf("report follows:") + 15, body.lastIndexOf("</agent-message>")).trim() });
  }

  // One entry per launch or resume of an agent.
  const counter = new Map<string, number>();
  const invocations: Invocation[] = [];
  const toolList: ToolUse[] = [];
  const inputsOf = new Map<string, { run: AgentRun; inputs: Map<string, Json> }>();
  for (const run of [...a.agents].sort((p, q) => p.startedAt - q.startedAt)) {
    const lines = subs.get(run.toolUseId) ?? [];
    const windows = (run.spans.length ? run.spans : [[run.startedAt, Infinity] as [number, number]]).map((s) => s);
    const mine: Invocation[] = windows.map((span, k) => {
      const n = (counter.get(run.type) ?? 0) + 1;
      counter.set(run.type, n);
      const from = span[0] - 2000;
      const to = windows[k + 1] ? windows[k + 1][0] - 2000 : Infinity;
      const tokens = emptyBuckets();
      for (const r of responsesOf(lines.filter((o) => time(o) >= from && time(o) < to), { sidechain: true })) addBuckets(tokens, r.tokens);
      const phase: Phase = run.status === "cancelled" ? "discarded" : REVIEW.test(run.type) ? "review" : /planner|architect/.test(run.type) ? "planning" : span[0] > firstReviewEnd ? "correction" : /document/.test(run.type) ? "documentation" : /\btests?\b|testing/i.test(run.description) ? "testing" : "development";
      const profile = read(join(root, ".claude", "agents", `${run.type.replace(/[^\w-]/g, "")}.md`));
      const report = [...reports].reverse().find((r) => r.from === run.id && r.at >= from && r.at < to)?.text ?? (k === 0 ? run.report : "");
      return {
        id: `${run.type}/invocation-${String(n).padStart(3, "0")}`, agent: run.type, n, agentId: run.id, model: responsesOf(lines, { sidechain: true })[0]?.model ?? null, phase,
        trigger: run.triggers[k] ?? (k === 0 ? run.toolUseId : null), objective: run.description, instruction: k === 0 ? run.prompt : (sent.get(run.triggers[k]) ?? ""), report, systemPrompt: profile || null,
        status: run.denied ? "DENIED" : run.status === "open" ? "UNKNOWN" : run.status.toUpperCase(), startedAt: span[0], endedAt: run.spans.length ? span[1] : null, activeMs: run.spans.length ? span[1] - span[0] : 0,
        tokens, tools: {}, filesRead: [], filesWritten: [], testRuns: [], errors: 0,
      };
    });
    const pick = (at: number) => [...mine].reverse().find((i) => at >= i.startedAt - 2000) ?? mine[0];
    const { uses, inputs } = toolUses({ lines, by: run.type, invocation: (at) => pick(at).id }, root, screenshots);
    inputsOf.set(run.toolUseId, { run, inputs });
    for (const u of uses) {
      const i = mine.find((x) => x.id === u.invocation)!;
      i.tools[u.tool] = (i.tools[u.tool] ?? 0) + 1;
      if (u.failed) i.errors++;
      if (u.tool === "Read" && !i.filesRead.includes(u.target)) i.filesRead.push(u.target);
      if ((u.tool === "Write" || u.tool === "Edit") && !u.failed && !i.filesWritten.includes(u.target)) i.filesWritten.push(u.target);
    }
    for (const i of mine) {
      for (const u of uses.filter((x) => x.invocation === i.id && x.tool === "Bash")) i.testRuns.push(...testRuns(u.output, u.at, run.type).map((t) => `${t.runner} ${t.passed}/${t.total}`));
    }
    invocations.push(...mine);
    toolList.push(...uses);
  }
  const coordinator = toolUses({ lines: main, by: "coordinator", invocation: () => null }, root, screenshots);
  toolList.push(...coordinator.uses);
  toolList.sort((p, q) => p.at - q.at);
  screenshots.sort((p, q) => p.at - q.at);

  // Who wrote each file: a Write/Edit call is proof; a shell command or the time it changed is only a hint.
  const code = readProject(root);
  const shellWrite = /(>|sed -i|open\([^)]*["']w|write_text|writeFile|cat <<)/;
  const files: FileInfo[] = code.files.map((f) => {
    const direct = [...new Set(toolList.filter((u) => (u.tool === "Write" || u.tool === "Edit") && !u.failed && u.target === f.path).map((u) => u.invocation ?? "coordinator"))];
    const changed = f.modifiedAt >= a.startedAt - 1000;
    let authors = direct;
    let confidence: FileInfo["confidence"] = direct.length ? "VERIFIED" : "UNKNOWN";
    if (!authors.length && changed) {
      const name = basename(f.path);
      const shell = [...inputsOf.values()].flatMap(({ run, inputs }) => [...inputs.values()].filter((i) => typeof i.command === "string" && shellWrite.test(i.command) && i.command.includes(name)).map(() => run));
      const during = invocations.filter((i) => i.endedAt && f.modifiedAt >= i.startedAt && f.modifiedAt <= i.endedAt && i.phase !== "review" && i.phase !== "discarded");
      authors = [...new Set(shell.length ? invocations.filter((i) => shell.some((r) => r.id === i.agentId) && i.phase !== "discarded").map((i) => i.id) : during.map((i) => i.id))];
      if (authors.length) confidence = "INFERRED";
    }
    return { path: f.path, bytes: f.bytes, lines: f.lines, language: f.language, origin: f.bornAt < a.startedAt - 1000 ? "preexisting" : "created", authors, confidence };
  });

  const correction = invocations.find((i) => i.phase === "correction");
  const all = [main, ...subs.values()];
  const diffs: Diff[] = [];
  if (correction) {
    for (const f of code.files) {
      if (f.modifiedAt < correction.startedAt) continue;
      const before = snapshotBefore(all, join(root, f.path), correction.startedAt);
      const patch = before && before.content !== f.text ? unifiedDiff(before.content, f.text, f.path) : "";
      if (before && patch) diffs.push({ path: f.path, before: before.content, after: f.text, patch, beforeSource: `${before.source} anterior a la corrección; "después" es el archivo actual en disco` });
    }
  }

  // Incidents: numbered review findings, failed tool calls, failing test runs and stopped agents.
  const incidents: Incident[] = [];
  const add = (i: Partial<Incident> & Pick<Incident, "id" | "category" | "title">) =>
    incidents.push({ severity: "sin informar", detectedBy: "UNKNOWN", introducedBy: "UNKNOWN", assignedTo: "UNKNOWN", files: [], requirement: "UNKNOWN", detectedAt: null, resolvedAt: null, rootCause: "UNKNOWN", evidence: "", correction: "", previousAttempts: "Ninguno observado", validation: "", status: "DETECTED", confidence: "VERIFIED", ...i });
  for (const f of reviewFindings(invocations)) {
    const fix = invocations.find((i) => i.phase === "correction" && i.startedAt >= (f.by.endedAt ?? 0) && new RegExp(`\\b${f.code}\\b`).test(`${i.objective} ${i.instruction}`));
    const after = a.tests.filter((t) => fix?.endedAt && t.at >= fix.endedAt);
    const verified = !!f.closed && after.length > 0 && after.every((t) => t.passed === t.total);
    add({
      id: f.code, category: "review_finding", severity: f.severity, title: f.title, detectedBy: f.by.id, assignedTo: fix?.id ?? "UNKNOWN", detectedAt: f.by.endedAt, resolvedAt: fix?.endedAt ?? null,
      requirement: /AC\d+/.exec(`${f.header} ${f.title}`)?.[0] ?? "UNKNOWN",
      evidence: f.body, correction: fix?.report ?? "", validation: [f.closed ? `Recheck en ${f.closed.id}: cerrado` : "Sin recheck que lo cierre", after.map((t) => `${t.runner} ${t.passed}/${t.total} (${t.by})`).join(", ")].filter(Boolean).join(". "),
      status: verified ? "VERIFIED" : fix ? "CORRECTED" : "UNRESOLVED",
    });
  }
  let e = 0;
  for (const u of toolList.filter((x) => x.failed)) add({ id: `TOOL-${++e}`, category: /doesn't want to proceed|permission/i.test(u.output) ? "permission_or_stop" : "tool_error", title: `${u.tool}: ${oneLine(u.target, 80)}`, detectedBy: u.invocation ?? "coordinator", detectedAt: u.at, evidence: u.output });
  for (const t of a.tests.filter((x) => x.passed < x.total)) add({ id: `TEST-${++e}`, category: "failed_test", title: `${t.runner}: ${t.total - t.passed} fallidos`, detectedBy: t.by, detectedAt: t.at });
  for (const i of invocations.filter((x) => x.status === "CANCELLED")) add({ id: `STOP-${++e}`, category: "cancelled_delegation", title: `${i.id} detenido: ${i.objective}`, detectedBy: "coordinator", detectedAt: i.endedAt, status: "DETECTED", evidence: coordinator.uses.find((u) => u.tool === "TaskStop" && u.at >= i.startedAt)?.output ?? "" });
  for (const n of notes.incidents ?? []) {
    const found = incidents.find((i) => i.id === n.id);
    if (found) Object.assign(found, n);
    else add({ category: "other", title: n.id, confidence: "INFERRED", ...n });
  }

  const plan = read(join(root, ".mateide", "native", "plan.md"));
  const requirements: Requirement[] = notes.requirements ?? [...plan.matchAll(/^\s*-\s*(AC\d+)\s+(.+(?:\n {2,}(?!-).+)*)/gm)].map((m) => ({
    id: m[1], text: oneLine(m[2], 400), origin: "plan.md (escrito por el coordinador)", assignedTo: "UNKNOWN", files: [], tests: [], evidence: "Sin trazabilidad automática por requisito", status: "UNKNOWN", confidence: "UNKNOWN",
  }));

  let project: Json = {};
  try {
    project = JSON.parse(read(join(root, ".mateide", "project.json")) || "{}");
  } catch {
    /* no wizard selection */
  }
  const profiles = join(root, ".claude", "agents");
  const messages = main.flatMap((o) => (o.type === "assistant" ? (o.message?.content ?? []).filter((b: Json) => b.type === "text" && b.text.trim()).map((b: Json) => ({ at: time(o), text: b.text.trim() })) : []));
  const tools: Record<string, number> = {};
  for (const u of coordinator.uses) tools[u.tool] = (tools[u.tool] ?? 0) + 1;
  const interventions = main.filter((o) => o.type === "user" && o.origin?.kind === "human").slice(1).map((o) => ({ at: time(o), text: oneLine(a.commands.find((c) => Math.abs(c.at - time(o)) < 2000)?.args || text(o.message.content), 200) }));

  const events: Event[] = [
    ...a.commands.map((c) => ({ at: c.at, actor: "user", type: "command", summary: `/${c.name} ${oneLine(c.args, 160) || "(sin argumento)"}`, confidence: "VERIFIED" as const })),
    ...messages.map((m) => ({ at: m.at, actor: "coordinator", type: "message", summary: oneLine(m.text), confidence: "VERIFIED" as const })),
    ...invocations.flatMap((i) => [
      { at: i.startedAt, actor: "coordinator", type: "delegation", summary: `→ ${i.id}: ${i.objective}`, confidence: "VERIFIED" as const, phase: i.phase },
      ...(i.endedAt ? [{ at: i.endedAt, actor: i.id, type: i.status === "CANCELLED" ? "stopped" : "handback", summary: `${i.status}: ${oneLine(i.report, 200) || i.objective}`, confidence: "VERIFIED" as const, phase: i.phase }] : []),
    ]),
    ...a.messages.filter((m) => m.admission !== "RESUMED").map((m) => ({ at: m.at, actor: "coordinator", type: "message_without_activation", summary: `SendMessage ${m.admission}`, confidence: "VERIFIED" as const })),
    ...toolList.filter((u) => u.tool === "Write" || u.tool === "Edit" || u.failed).map((u) => ({ at: u.at, actor: u.invocation ?? "coordinator", type: u.failed ? "error" : "file", summary: `${u.tool} ${u.target}`, confidence: "VERIFIED" as const })),
    ...a.tests.map((t) => ({ at: t.at, actor: t.by, type: "test", summary: `${t.runner} ${t.passed}/${t.total}`, confidence: "VERIFIED" as const })),
  ].sort((p, q) => p.at - q.at);

  const completed = invocations.filter((i) => i.status === "COMPLETED").length;
  const tasks = w.tasksTotal;
  const last = [...new Map(a.tests.map((t) => [t.runner, t])).values()];
  const passed = last.reduce((n, t) => n + t.passed, 0);
  const run = last.reduce((n, t) => n + t.total, 0);
  const found = incidents.filter((i) => i.category === "review_finding");
  const rework = invocations.filter((i) => i.phase === "correction").reduce((n, i) => n + sumTokens(i.tokens), 0);
  const evaluable = requirements.filter((r) => r.status !== "UNKNOWN");
  const metric = (name: string, num: number, den: number, formula: string, source: string, percent = true): Metric => ({ name, value: den ? (percent ? `${Math.round((num / den) * 1000) / 10}%` : String(num / den)) : "N/A", formula, numerator: String(num), denominator: String(den), source });
  const metrics: Metric[] = [
    { name: "Intervenciones humanas", value: String(interventions.length), formula: "mensajes escritos por la persona después del primero", numerator: String(interventions.length), denominator: "-", source: "transcript (origin=human)" },
    metric("Tareas del plan completadas", w.tasksDone, tasks, "tareas [x] / tareas del plan (marcadas por el propio coordinador)", "plan.md"),
    metric("Delegaciones con entrega", completed, invocations.length, "invocaciones COMPLETED / invocaciones (una detenida a propósito cuenta como no entregada)", "notificaciones de tarea"),
    metric("Self-healing", found.filter((i) => i.status === "VERIFIED").length, found.length, "hallazgos de revisión corregidos y verificados / hallazgos numerados", "informes del revisor y tests"),
    metric("Cobertura de requisitos", evaluable.filter((r) => r.status === "IMPLEMENTED_AND_VERIFIED").length, evaluable.length, "requisitos implementados y verificados / requisitos evaluables", "matriz de requisitos"),
    metric("Tests aprobados", passed, run, "aprobados / ejecutados en la última corrida de cada runner", "salida de los runners"),
    { name: "Recuperación de regresiones", value: "N/A", formula: "regresiones corregidas / regresiones observadas", numerator: "0", denominator: "0", source: "no se observó ninguna corrida fallida" },
    metric("Retrabajo (tokens)", rework, sumTokens(a.total), "tokens de invocaciones de corrección / tokens totales", "transcripts"),
    metric("Cobertura de validación", requirements.filter((r) => r.evidence && r.status === "IMPLEMENTED_AND_VERIFIED").length, requirements.length, "requisitos con evidencia de ejecución / requisitos identificados", "matriz de requisitos"),
    { name: "Hallazgos sin resolver", value: String(incidents.filter((i) => i.status === "UNRESOLVED").length), formula: "incidencias UNRESOLVED", numerator: String(incidents.filter((i) => i.status === "UNRESOLVED").length), denominator: "-", source: "incidencias" },
    { name: "Tiempo hasta la primera versión funcionando", value: "N/A", formula: "primer comprobación end-to-end − primer prompt", numerator: "-", denominator: "-", source: "requiere criterio del auditor" },
    { name: "Tiempo hasta la entrega", value: `${Math.round((a.lastAt - a.startedAt) / 1000)} s`, formula: "última línea − primera línea del transcript", numerator: "-", denominator: "-", source: "transcript" },
  ];
  for (const m of notes.metrics ?? []) {
    const k = metrics.findIndex((x) => x.name === m.name);
    if (k < 0) metrics.push(m);
    else metrics[k] = m;
  }

  const limits = [
    "El razonamiento privado del modelo no se lee ni se incluye.",
    "El system prompt completo de Claude Code no queda en los registros: de cada agente se conserva su perfil del proyecto.",
    "La autoría de archivos escritos desde el shell es INFERRED.",
    ...(existsSync(join(root, ".git")) ? [] : ["El proyecto no tiene Git: no hay historial de versiones."]),
  ];
  return {
    generatedAt: new Date(now).toISOString(), project: basename(root), root, runId: sessionId, provider: "Claude Code CLI", model: a.model, state: w.label,
    startedAt: a.startedAt, endedAt: a.lastAt, durationMs: a.lastAt - a.startedAt,
    prompts: a.commands.map((c) => ({ at: c.at, text: `/${c.name} ${c.args}`.trim() })), plan,
    agentsAvailable: existsSync(profiles) ? readdirSync(profiles).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)) : [],
    agentsSelected: Array.isArray(project.agents) ? project.agents.map(String) : [],
    invocations, coordinator: { tokens: a.own, tools, writes: coordinator.uses.filter((u) => (u.tool === "Write" || u.tool === "Edit") && !u.failed).map((u) => u.target), messages },
    tokens: a.total, events, toolUses: toolList, tests: a.tests.map((t) => ({ ...t })), files, incidents, requirements, metrics, diffs, dependencies: code.dependencies,
    findings: [...(notes.findings ?? []), ...code.findings], interventions, screenshots, notes, limits,
  };
}
