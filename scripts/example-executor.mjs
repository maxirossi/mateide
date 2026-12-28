// Writes one complete simulated execution as Markdown. No model is run.
//   node scripts/example-executor.mjs <output.md>
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HumanControl } from "../src/autonomous/checkpoints.ts";
import { ExecutionController } from "../src/autonomous/execution.ts";
import { AgentExecutor } from "../src/autonomous/executor.ts";
import { fakeProvider } from "../src/autonomous/executor-providers.ts";
import { AGENTS } from "../src/autonomous/agents.ts";
import { PermissionManager } from "../src/autonomous/permissions.ts";
import { Provenance } from "../src/autonomous/provenance.ts";
import { TechnicalDecisions } from "../src/autonomous/registry.ts";
import { snapshot } from "../src/autonomous/revision.ts";
import { Store } from "../src/autonomous/store.ts";

const tmp = mkdtempSync(join(tmpdir(), "mate-example-"));
const ws = join(tmp, "workspace");
mkdirSync(ws);
writeFileSync(join(ws, "app.py"), "def total(items):\n    return sum(items)\n");
const c = new ExecutionController(new Store(join(tmp, "ai.sqlite")));
const id = c.create({ workspaceId: "example", workspacePath: ws, prompt: 'Guardar gastos. No utilizar sockets. password = "example-only"', model: "simulated", provider: "fake" });
const permissions = new PermissionManager(c.store);
const architect = { ...AGENTS.find((a) => a.role === "architect"), enabled: true };
permissions.decide({ workspaceId: "example", agentId: architect.id, capability: "filesystem.read", resourceScope: ws, runId: id }, "allow_run");
let turn = 0;
const answers = [
  { summary: "Una tabla de gastos.", decisions: [{ category: "DATABASE", title: "Persistencia", decision: "Usar MongoDB", rationale: "Los gastos son documentos." }] },
  { summary: "Esquema relacional.", decisions: [{ category: "DATABASE", title: "Persistencia", decision: "Usar PostgreSQL", rationale: "Indicado por la persona." }] },
];
const provider = fakeProvider(async function* () {
  const event = (type, payload = {}) => ({ runId: id, taskId: null, agentId: architect.id, providerId: "fake", timestamp: new Date().toISOString(), type, payload });
  yield event("execution.started");
  yield event("execution.completed", { text: JSON.stringify(answers[turn++]), usage: { inputTokens: 640 + turn, outputTokens: 80, cacheReadTokens: null, cacheCreationTokens: null, reportedCostUsd: null, turns: 1, durationMs: 1200, model: null, sessionId: null, toolCalls: 0 } });
});
const capabilities = { backend: "example", runners: { unittest: true, node: false }, sockets: false, loopback: false, levels: { UNIT: true, INTEGRATION_IN_PROCESS: true, INTEGRATION_HTTP: false, E2E: false }, smoke: { MODULE_IMPORT: true, IN_PROCESS: true, APPLICATION_START: false, HTTP_LOOPBACK: false, USER_JOURNEY: false }, reasons: {} };
const executor = new AgentExecutor({ controller: c, providers: { fake: provider }, permissions, capabilities, thermal: { sample: () => ({ temperature: 50, level: "normal", record: false }), watch: () => () => {} }, stagingRoot: join(tmp, "staging"), agents: [architect] });
c.startPlanning(id, snapshot(ws, null));
const first = await executor.invoke({ executionId: id, role: "architect", requestId: "plan-1" });
const decisions = new TechnicalDecisions(c.store);
decisions.autoApprove(id, first.decisionIds[0]);
c.pause(id, "user");
const human = new HumanControl(c).intervene({ executionId: id, action: "REPLAN", instructions: "Utilizar PostgreSQL.", createdBy: "person" });
c.resume(id, snapshot(ws, null));
const result = await executor.invoke({ executionId: id, role: "architect", requestId: "plan-2" });
const p = new Provenance(c);
const snap = p.snapshot(result.invocationId);
const inv = c.ledger.invocation(result.invocationId);
decisions.decide(id, { category: "DATABASE", title: "Persistencia", decision: "PostgreSQL", rationale: "Elegido por la persona.", supersedesDecisionId: first.decisionIds[0] }, { createdBy: "person", reason: "preferencia" });
const json = (v) => `\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\``;
const text = [
  "# Ejemplo de ejecución simulada", "Generado con `node scripts/example-executor.mjs`. El proveedor es un guion: no se llamó a ningún modelo.",
  "## Agente seleccionado", json({ agentId: architect.id, role: architect.role, version: snap.agentVersion, provider: snap.provider, model: snap.model }),
  "## Intervención humana", json({ action: human.action, scope: human.scope, instructions: human.instructions }),
  "## Prompt efectivo, como quedó guardado", `\`\`\`\n${p.content(snap.effectivePromptHash)}\n\`\`\``,
  "## Snapshot", json(snap),
  "## Decisiones técnicas", json(decisions.list(id).map(({ title, decision, status, supersedesDecisionId }) => ({ title, decision, status, supersedesDecisionId }))),
  "## Eventos, en orden", json(c.store.events(id, 200).filter((e) => e.attemptId === result.invocationId).map((e) => ({ seq: e.seq, type: e.type, data: e.data }))),
  "## Consumo (simulado)", json(inv.usage),
  "## Revisiones", json({ input: inv.inputRevision, output: inv.outputRevision }),
  "## Resultado", json({ ...result, stagingPath: result.stagingPath && "<staging>" }),
].join("\n\n");
writeFileSync(process.argv[2], `${text.replaceAll(tmp, "<tmp>")}\n`);
c.store.close();
rmSync(tmp, { recursive: true, force: true });
