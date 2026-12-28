// The written documents of an audit: Markdown, Mermaid and CSV, all from the same AuditData.
import { duration } from "../lifecycle/manager.ts";
import { sumTokens, type AuditData, type Invocation, type Qa } from "./model.ts";

export const clock = (at: number | null) => (at ? new Date(at).toISOString().slice(11, 19) : "—");
const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim() || "—";
export const table = (head: string[], rows: unknown[][]) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n") + "\n";
const list = (items: string[] | undefined, empty = "_Sin datos._") => (items?.length ? items.map((i) => `- ${i}`).join("\n") + "\n" : `${empty}\n`);
const quote = (s: string) => (s ? s.split("\n").map((l) => `> ${l}`).join("\n") : "> (no recuperable)");
const tag = (c: string) => `\`${c}\``;
const qa = (items: Qa[] | undefined) => (items?.length ? items.map((q, i) => `### ${i + 1}. ${q.question}\n\n${q.answer} ${tag(q.confidence)}\n`).join("\n") : "_Requiere criterio del auditor: no hay anotaciones para esta ejecución._\n");
const fence = (lang: string, body: string) => `\`\`\`\`${lang}\n${body.trimEnd()}\n\`\`\`\`\n`;
export const slug = (s: string) => s.replace(/[^\w.-]+/g, "-");

export function csv(head: string[], rows: unknown[][]): string {
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const q = (v: unknown) => {
    const s = String(v ?? "");
    return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  return [head, ...rows].map((r) => r.map(q).join(",")).join("\n") + "\n";
}

const label = (s: string) => s.replace(/["\n;:#<>]/g, " ").slice(0, 60);
export function mermaid(d: AuditData): Record<string, string> {
  const agents = [...new Set(d.invocations.map((i) => i.agent))];
  const alias = (a: string) => `P${agents.indexOf(a)}`;
  const messages = d.invocations.flatMap((i) => [
    { at: i.startedAt, line: `  O->>${alias(i.agent)}: ${label(i.objective)}${i.n > 1 || i.phase === "correction" ? ` (${i.phase})` : ""}` },
    { at: i.endedAt ?? d.endedAt, line: `  ${alias(i.agent)}-->>O: ${i.status === "COMPLETED" ? "entrega" : i.status.toLowerCase()}` },
  ]);
  const paths = d.requirements.filter((r) => r.files.length);
  return {
    "sequence.mmd": ["sequenceDiagram", "  participant O as Coordinador", ...agents.map((a) => `  participant ${alias(a)} as ${a}`), ...messages.sort((p, q) => p.at - q.at).map((m) => m.line)].join("\n") + "\n",
    "delegations.mmd": ["flowchart LR", "  U[Usuario] --> O[Coordinador]", ...d.invocations.map((i, k) => `  O -->|${k + 1}| I${k}["${i.id} · ${i.status}"]`)].join("\n") + "\n",
    "dependencies.mmd": ["flowchart LR", ...d.invocations.filter((i) => i.phase !== "discarded").flatMap((i, k, all) => (k ? [`  I${k - 1}["${all[k - 1].id}"] --> I${k}["${i.id}"]`] : [])), ...paths.map((r) => `  ${r.id}[${r.id}] -.-> ${r.id}f["${r.files.join(", ")}"]`)].join("\n") + "\n",
    "gantt.mmd": ["gantt", "  title Delegaciones", "  dateFormat x", "  axisFormat %H:%M", ...d.invocations.filter((i) => i.endedAt).map((i) => `  ${label(i.id)} ${label(i.objective)} :${i.phase === "correction" ? "crit, " : ""}${i.startedAt}, ${i.endedAt}`)].join("\n") + "\n",
  };
}

const tokensRow = (name: string, t: AuditData["tokens"]) => [name, t.input, t.output, t.cacheRead, t.cacheWrite, sumTokens(t)];
const TOKEN_HEAD = ["", "Input", "Output", "Cache read", "Cache creation", "Total procesado"];
function group(d: AuditData, key: (i: Invocation) => string) {
  const out = new Map<string, AuditData["tokens"]>();
  for (const i of d.invocations) {
    const t = out.get(key(i)) ?? { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, messages: 0 };
    for (const k of ["input", "output", "thinking", "cacheRead", "cacheWrite", "messages"] as const) t[k] += i.tokens[k];
    out.set(key(i), t);
  }
  return out;
}

export function summaryRows(d: AuditData): [string, string][] {
  const count = (s: string) => d.files.filter((f) => f.origin === s).length;
  const last = [...new Map(d.tests.map((t) => [t.runner, t])).values()];
  const reqs = (s: string) => d.requirements.filter((r) => r.status === s).length;
  return [
    ["Proyecto", d.project], ["Fecha", new Date(d.startedAt).toISOString().slice(0, 10)], ["Inicio (UTC)", clock(d.startedAt)], ["Fin (UTC)", clock(d.endedAt)], ["Duración", duration(d.durationMs)],
    ["Proveedor", d.provider], ["Modelo", d.model ?? "UNKNOWN"], ["Agentes disponibles", String(d.agentsAvailable.length)], ["Agentes elegidos en el asistente", String(d.agentsSelected.length)],
    ["Agentes utilizados", [...new Set(d.invocations.map((i) => i.agent))].join(", ")], ["Delegaciones (invocaciones)", String(d.invocations.length)], ["Herramientas ejecutadas", String(d.toolUses.length)],
    ["Archivos creados", String(count("created"))], ["Archivos preexistentes", String(count("preexisting"))],
    ["Tests (última corrida)", `${last.reduce((n, t) => n + t.passed, 0)}/${last.reduce((n, t) => n + t.total, 0)}`], ["Incidencias", String(d.incidents.length)], ["Correcciones de hallazgos", String(d.incidents.filter((i) => i.category === "review_finding" && i.status !== "UNRESOLVED").length)],
    ["Requisitos verificados", `${reqs("IMPLEMENTED_AND_VERIFIED")}/${d.requirements.length}`], ["Requisitos pendientes o sin verificar", String(d.requirements.length - reqs("IMPLEMENTED_AND_VERIFIED"))],
    ["Intervenciones humanas", String(d.interventions.length)], ["Tokens procesados", String(sumTokens(d.tokens))], ["Estado final", d.state],
    ...Object.entries(d.notes.overview ?? {}),
  ];
}

const agentDoc = (i: Invocation, d: AuditData) => [
  `## ${i.id}`,
  table(["Campo", "Valor"], [["Agent ID", i.agentId], ["Nombre", i.agent], ["Fase / rol", i.phase], ["Modelo", i.model], ["Proveedor", d.provider], ["Objetivo", i.objective], ["Inicio", clock(i.startedAt)], ["Fin", clock(i.endedAt)], ["Duración", duration(i.activeMs)], ["Estado", i.status], ["Tokens", sumTokens(i.tokens)], ["Errores de herramientas", i.errors]]),
  `**Herramientas:** ${Object.entries(i.tools).map(([k, v]) => `${k} ×${v}`).join(", ") || "—"}\n`,
  `**Archivos leídos:** ${i.filesRead.join(", ") || "—"}\n`,
  `**Archivos escritos (Write/Edit):** ${i.filesWritten.join(", ") || "—"}\n`,
  `**Atribuidos al agente (incluye INFERRED):** ${d.files.filter((f) => f.authors.includes(i.id)).map((f) => `${f.path} ${tag(f.confidence)}`).join(", ") || "—"}\n`,
  `**Tests ejecutados:** ${i.testRuns.join(", ") || "ninguno observado"}\n`,
  `**Instrucción recibida:**\n\n${quote(i.instruction)}\n`,
  `**Resultado entregado:**\n\n${quote(i.report)}\n`,
].join("\n\n");

export function documents(d: AuditData): Record<string, string> {
  const n = d.notes;
  const out: Record<string, string> = {};
  const doc = (name: string, title: string, ...body: string[]) => (out[name] = `# ${title}\n\n${body.join("\n")}`);
  const agents = [...new Set(d.invocations.map((i) => i.agent))];
  const last = [...new Map(d.tests.map((t) => [t.runner, t])).values()];
  doc("00-executive-summary.md", `Auditoría de ejecución: ${d.project}`, table(["Indicador", "Valor"], summaryRows(d)), "## Conclusiones\n", qa(n.conclusions), "## Límites de esta auditoría\n", list(d.limits), n.author ? `_Las anotaciones de auditor son de ${n.author}._\n` : "");
  doc("01-original-prompt.md", "Prompt original", ...d.prompts.map((p) => `## ${clock(p.at)} UTC\n\n${fence("text", p.text)}`), "## Plan escrito por el coordinador\n", fence("markdown", d.plan || "(no hay plan.md)"));
  doc("02-requirements.md", "Matriz de trazabilidad", table(["ID", "Requisito", "Origen", "Asignado", "Implementación", "Tests", "Evidencia", "Estado", "Confianza"], d.requirements.map((r) => [r.id, r.text, r.origin, r.assignedTo, r.files.join(", "), r.tests.join(", "), r.evidence, r.status, r.confidence])));
  doc("03-architecture.md", "Arquitectura", list(n.architecture), "## Dependencias importadas\n", list(d.dependencies), "## Archivos\n", table(["Archivo", "Lenguaje", "Líneas", "Origen", "Autor", "Confianza"], d.files.map((f) => [f.path, f.language, f.lines, f.origin, f.authors.join(", "), f.confidence])));
  const writes = d.invocations.reduce((s, i) => s + (i.tools.Write ?? 0) + (i.tools.Edit ?? 0), 0);
  const delegated = d.invocations.reduce((s, i) => s + Object.values(i.tools).reduce((a, b) => a + b, 0), 0);
  doc("04-orchestrator-analysis.md", "Coordinador",
    table(["Medida", "Coordinador", "Subagentes"], [["Llamadas a herramientas", d.toolUses.length - delegated, delegated], ["Write/Edit", d.coordinator.writes.length, writes], ["Tokens", sumTokens(d.coordinator.tokens), sumTokens(d.tokens) - sumTokens(d.coordinator.tokens)]]),
    `**Escrituras directas del coordinador:** ${[...new Set(d.coordinator.writes)].join(", ") || "ninguna con Write/Edit"}\n`,
    `**Herramientas del coordinador:** ${Object.entries(d.coordinator.tools).map(([k, v]) => `${k} ×${v}`).join(", ")}\n`,
    ...(n.orchestrator ?? []).map((o) => `## ${o.topic}\n\n${o.text} ${tag(o.confidence)}\n`),
    "## Lo que dijo mientras coordinaba\n", list(d.coordinator.messages.map((m) => `${clock(m.at)} — ${m.text.replace(/\s+/g, " ")}`)));
  doc("05-agent-analysis.md", "Agentes", table(["Invocación", "Fase", "Estado", "Duración", "Tokens", "Objetivo"], d.invocations.map((i) => [i.id, i.phase, i.status, duration(i.activeMs), sumTokens(i.tokens), i.objective])), ...agents.map((a) => `## ${a}\n\n${n.agents?.[a] ?? "_Sin evaluación del auditor._"}\n`), `**Sin participación:** ${d.agentsAvailable.filter((a) => !agents.includes(a)).join(", ") || "—"}\n`);
  doc("06-execution-timeline.md", "Línea de tiempo", table(["UTC", "Actor", "Tipo", "Detalle", "Confianza"], d.events.map((e) => [clock(e.at), e.actor, e.type, e.summary, e.confidence])), fence("mermaid", mermaid(d)["gantt.mmd"]));
  doc("07-agent-communications.md", "Comunicación entre agentes", "Toda la comunicación pasó por el coordinador: no se observó ningún mensaje directo entre subagentes.\n",
    table(["#", "De", "A", "UTC", "Tarea", "Depende de", "Resultado", "Duración", "Tokens"], d.invocations.map((i, k) => [k + 1, "Coordinador", i.id, clock(i.startedAt), i.objective, d.invocations.slice(0, k).filter((p) => p.endedAt && p.endedAt <= i.startedAt && p.phase !== "discarded").at(-1)?.id ?? "—", i.status, duration(i.activeMs), sumTokens(i.tokens)])),
    fence("mermaid", mermaid(d)["sequence.mmd"]), fence("mermaid", mermaid(d)["delegations.mmd"]));
  doc("08-tool-executions.md", "Herramientas", table(["UTC", "Quién", "Herramienta", "Objetivo", "Resultado"], d.toolUses.map((u) => [clock(u.at), u.invocation ?? "coordinador", u.tool, u.target, u.failed ? "ERROR" : "ok"])));
  doc("09-incidents.md", "Incidencias", table(["ID", "Categoría", "Severidad", "Estado", "Título"], d.incidents.map((i) => [i.id, i.category, i.severity, i.status, i.title])), "Cada ficha está en `incidents/`.\n");
  const fixed = d.incidents.filter((i) => i.category === "review_finding");
  doc("10-self-healing.md", "Autocorrección", fixed.length ? table(["ID", "Detectó", "Corrigió", "Detección", "Resolución", "Demora", "Estado"], fixed.map((i) => [i.id, i.detectedBy, i.assignedTo, clock(i.detectedAt), clock(i.resolvedAt), i.detectedAt && i.resolvedAt ? duration(i.resolvedAt - i.detectedAt) : "—", i.status])) : "_No se observaron hallazgos de revisión._\n", "## Diffs de la corrección\n", list(d.diffs.map((x) => `diffs/${slug(x.path)}.diff (${x.beforeSource})`)));
  doc("11-testing.md", "Testing", table(["UTC", "Quién ejecutó", "Runner", "Aprobados", "Total"], d.tests.map((t) => [clock(t.at), t.by, t.runner, t.passed, t.total])), `**Última corrida:** ${last.map((t) => `${t.runner} ${t.passed}/${t.total}`).join(", ") || "ninguna"}\n`, qa(n.testing), "## Validaciones posteriores al experimento (sobre una copia)\n", list(n.posterior?.map((p) => `**${p.check}:** ${p.result}`), "_Ninguna._"));
  doc("12-code-quality.md", "Calidad del código", table(["ID", "Prioridad", "Área", "Hallazgo", "Dónde", "Confianza"], [...d.findings].sort((a, b) => ["high", "medium", "low"].indexOf(a.severity) - ["high", "medium", "low"].indexOf(b.severity)).map((f) => [f.id, f.severity, f.area, f.text, f.location, f.confidence])));
  doc("13-token-usage.md", "Tokens", "Cada respuesta se cuenta una vez por `message.id`. Total = input + output + cache read + cache creation. Los subagentes están incluidos en el total de la sesión y no se suman dos veces. Son tokens procesados, no generados. La sesión usó una suscripción: no hay costo por token informado.\n",
    "## Sesión\n", table(TOKEN_HEAD, [tokensRow("Total", d.tokens), tokensRow("Coordinador", d.coordinator.tokens)]),
    "## Por agente\n", table(TOKEN_HEAD, [...group(d, (i) => i.agent)].map(([k, t]) => tokensRow(k, t))),
    "## Por fase\n", table(TOKEN_HEAD, [...group(d, (i) => i.phase)].map(([k, t]) => tokensRow(k, t))),
    "## Por invocación (tarea)\n", table(TOKEN_HEAD, d.invocations.map((i) => tokensRow(i.id, i.tokens))));
  doc("14-autonomy-metrics.md", "Métricas de autonomía", table(["Métrica", "Valor", "Fórmula", "Numerador", "Denominador", "Fuente"], d.metrics.map((m) => [m.name, m.value, m.formula, m.numerator, m.denominator, m.source])));
  doc("15-lessons-learned.md", "Lecciones", list(n.lessons));
  doc("16-recommendations.md", "Recomendaciones", list(n.recommendations));

  for (const a of agents) out[`agents/${slug(a)}.md`] = `# ${a}\n\n${d.invocations.filter((i) => i.agent === a).map((i) => agentDoc(i, d)).join("\n\n")}\n\n## Perfil del agente en el proyecto\n\n${fence("markdown", d.invocations.find((i) => i.agent === a)?.systemPrompt ?? "(no recuperable)")}`;
  for (const i of d.incidents) {
    const diffs = d.diffs.filter((x) => i.files.includes(x.path));
    out[`incidents/${slug(i.id)}.md`] = `# ${i.id}: ${i.title}\n\n${table(["Campo", "Valor"], [["Incident ID", i.id], ["Category", i.category], ["Severity", i.severity], ["Detected by", i.detectedBy], ["Introduced by", i.introducedBy], ["Assigned to", i.assignedTo], ["Affected files", i.files.join(", ")], ["Related requirement", i.requirement], ["Detection timestamp", clock(i.detectedAt)], ["Resolution timestamp", clock(i.resolvedAt)], ["Time to resolution", i.detectedAt && i.resolvedAt ? duration(i.resolvedAt - i.detectedAt) : "—"], ["Root cause", i.rootCause], ["Previous unsuccessful attempts", i.previousAttempts], ["Validation after correction", i.validation], ["Final status", i.status], ["Confidence", i.confidence]])}\n## Evidence\n\n${fence("text", i.evidence || "(sin salida registrada)")}\n## Correction applied\n\n${fence("text", i.correction || "—")}${diffs.map((x) => `\n## Diff: ${x.path}\n\n${fence("diff", x.patch)}`).join("")}`;
  }
  for (const x of d.diffs) out[`diffs/${slug(x.path)}.diff`] = x.patch;
  for (const [name, body] of Object.entries(mermaid(d))) out[`diagrams/${name}`] = body;
  out["metrics/metrics.csv"] = csv(["metric", "value", "formula", "numerator", "denominator", "source"], d.metrics.map((m) => [m.name, m.value, m.formula, m.numerator, m.denominator, m.source]));
  out["metrics/invocations.csv"] = csv(["invocation", "agent", "phase", "status", "start", "end", "active_ms", "input", "output", "cache_read", "cache_creation", "total"], d.invocations.map((i) => [i.id, i.agent, i.phase, i.status, clock(i.startedAt), clock(i.endedAt), i.activeMs, i.tokens.input, i.tokens.output, i.tokens.cacheRead, i.tokens.cacheWrite, sumTokens(i.tokens)]));
  out["metrics/incidents.csv"] = csv(["id", "category", "severity", "status", "title", "detected_by", "assigned_to"], d.incidents.map((i) => [i.id, i.category, i.severity, i.status, i.title, i.detectedBy, i.assignedTo]));
  out["metrics/tool-calls.csv"] = csv(["time", "by", "tool", "target", "failed"], d.toolUses.map((u) => [clock(u.at), u.invocation ?? "coordinator", u.tool, u.target, u.failed]));
  return out;
}

/** Everything in one file, for people who want a single Markdown. */
export const singleMarkdown = (docs: Record<string, string>) => Object.entries(docs).filter(([k]) => k.endsWith(".md")).sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v).join("\n\n---\n\n");
