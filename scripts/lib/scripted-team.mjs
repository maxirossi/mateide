// A team of scripted agents for the workflow loop. It answers from a small project description; the engine, the
// executor, the sandbox and the gates are the real ones. No model is involved.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectCapabilities } from "../../src/autonomous/capabilities.ts";
import { EvidenceStore } from "../../src/autonomous/governance/evidence.ts";
import { ExecutionController } from "../../src/autonomous/execution.ts";
import { AgentExecutor } from "../../src/autonomous/executor.ts";
import { fakeProvider } from "../../src/autonomous/executor-providers.ts";
import { AGENTS } from "../../src/autonomous/agents.ts";
import { PermissionManager } from "../../src/autonomous/permissions.ts";
import { LinuxSandbox } from "../../src/autonomous/sandbox.ts";
import { Store } from "../../src/autonomous/store.ts";
import { sandboxRunner, WorkflowLoop } from "../../src/autonomous/workflow.ts";

export const sandbox = new LinuxSandbox();
export const capabilities = await detectCapabilities(sandbox);

export const put = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};

/**
 * A project of `n` independent or chained functions, one module and one task each.
 * `good(i)` / `bad(i)` are the right and the wrong implementation.
 */
export function project(n, { chain = false, requirement, smoke = true } = {}) {
  const name = (i) => `f${i}`;
  const file = (i) => `m${i}.py`;
  const good = (i) => `def f${i}(x):\n    return x + ${i}\n`;
  const bad = (i) => `def f${i}(x):\n    return x - ${i}\n`;
  const crash = (i) => `def f${i}(x):\n    return missing_name\n`;
  const ids = Array.from({ length: n }, (_, k) => k + 1);
  const plan = {
    criteria: ids.map((i) => ({ id: `c${i}`, text: `f${i}(1) returns ${1 + i}`, verification: "test", mandatory: true })),
    tasks: ids.map((i) => ({ id: `t${i}`, title: `Function ${name(i)}`, dependsOn: chain && i > 1 ? [`t${i - 1}`] : [], criteria: [`c${i}`], files: [file(i)] })),
    suites: ids.map((i) => ({ id: `s${i}`, module: `guard_${i}`, level: "UNIT", runner: "unittest", mandatory: true, criteria: [`c${i}`], protected: true, ...(smoke && i === 1 && { smoke: true }) })),
  };
  const test = (i, expected = 1 + i) => `import unittest\nfrom m${i} import f${i}\n\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(f${i}(1), ${expected})\n`;
  return { n, ids, plan, good, bad, crash, test, file, requirement: requirement ?? `Build ${n} small functions where f_i(x) returns x plus i. Keep each in its own module. No sockets.` };
}

const USAGE = { inputTokens: 200, outputTokens: 40, cacheReadTokens: null, cacheCreationTokens: null, reportedCostUsd: null, turns: 1, durationMs: 3, model: null, sessionId: null, toolCalls: 0 };
const WORK = { summary: "done", filesChanged: [], claims: [], blockers: [] };

const criteriaOf = (p, task) => p.plan.tasks.find((t) => t.id === task).criteria;

/**
 * The default behaviour of every role. `o.roles[role]` replaces it: it gets the request and a description of the call
 * and returns the answer, or yields provider events itself.
 */
export function team(p, o = {}) {
  const calls = [];
  const behave = async function* (request) {
    const role = /Your role now: (\w+)/.exec(request.prompt)[1];
    const task = /Current task (t\d+)/.exec(request.prompt)?.[1] ?? null;
    const call = { role, task, n: calls.filter((c) => c.role === role && c.task === task).length, request, prompt: request.prompt, cwd: request.cwd };
    calls.push(call);
    const event = (type, payload = {}) => ({ runId: request.runId, taskId: task, agentId: request.agentId, providerId: "fake", timestamp: new Date().toISOString(), type, payload });
    yield event("execution.started");
    const custom = o.roles?.[role] && (await o.roles[role](call, event));
    if (custom?.events) {
      yield* custom.events;
      return;
    }
    yield event("execution.completed", { text: JSON.stringify(custom ?? standard(p, call)), usage: USAGE });
  };
  return { provider: fakeProvider(behave), calls };
}

export function standard(p, call) {
  const { role, task, cwd, prompt } = call;
  const i = task ? Number(task.slice(1)) : null;
  switch (role) {
    case "analyst":
      return { statements: [{ id: "c1", text: "f1 adds one", kind: "EXPLICIT", quote: "returns x plus i", mandatory: true }, { id: "a1", text: "inputs are integers", kind: "ASSUMPTION", quote: "", mandatory: false }], questions: [] };
    case "architect":
      return { summary: "One module per function." };
    case "planner":
      return { plan: p.plan };
    case "specialist":
      return { summary: "checked my own responsibility", references: [prompt.includes("You may refer to: c1") ? "c1" : p.file(1)], concerns: [] };
    case "increment_review":
      return { verdicts: criteriaOf(p, task).map((k) => ({ criterion: k, met: true, evidence: "def f" })), conditions: [], conditionsMet: [] };
    case "increment_qa": {
      const ran = criteriaOf(p, task);
      return { verdicts: ran.map((k) => ({ criterion: k, met: true, evidence: "the protected test passes", tests: [`s${k.slice(1)}`] })), conditions: [], conditionsMet: [] };
    }
    case "test_author":
      return { tests: p.ids.filter((k) => prompt.includes(`guard_${k} (`)).map((k) => ({ module: `guard_${k}`, content: p.test(k) })) };
    case "developer": {
      // In a correction without a task number the prompt still names it.
      put(cwd, p.file(i), p.good(i));
      return { ...WORK, filesChanged: [p.file(i)] };
    }
    case "validator":
      return { classification: "IMPLEMENTATION_ERROR", confidence: 0.9, requirementId: "c1", evidence: "the value differs from the criterion", recommendedAction: "FIX_IMPLEMENTATION" };
    case "diagnostician":
      return { cause: "wrong operator", instructions: "add instead of subtracting", check: "the protected test passes" };
    case "debugger":
      put(cwd, p.file(i), p.good(i));
      return { ...WORK, filesChanged: [p.file(i)] };
    case "reviewer": {
      const open = [...prompt.matchAll(/^([0-9a-f-]{36}) \[\w+\](?: (\S+))?:/gm)].map((m) => m[1]);
      return {
        verdicts: p.plan.criteria.map((c) => ({ criterion: c.id, met: true, quote: "def f", file: p.file(Number(c.id.slice(1))) })), findings: [],
        ...(open.length && { findingVerdicts: open.map((findingId) => ({ findingId, verdict: "RESOLVED", evidence: "fixed", file: p.file(1) })) }),
      };
    }
    case "qa":
      return { cases: p.ids.map((k) => ({ criterion: `c${k}`, testRef: `s${k}`, outcome: "passed" })) };
    default:
      throw new Error(`no script for ${role}`);
  }
}

/** A temporary database, workspace and engine around one team. */
export function harness(p, o = {}) {
  const root = o.root ?? mkdtempSync(join(tmpdir(), "mate-loop-"));
  const dbPath = o.dbPath ?? join(root, "ai.sqlite");
  const ws = o.workspace ?? join(root, "workspace");
  mkdirSync(ws, { recursive: true });
  const t = team(p, o);
  const clock = o.clock ?? { now: Date.now() };
  const c = new ExecutionController(new Store(dbPath), () => clock.now);
  const permissions = new PermissionManager(c.store);
  const thermal = o.thermal ?? { sample: () => ({ temperature: 50, level: "normal", record: false }), watch: () => () => {} };
  const agents = o.agents ?? AGENTS;
  const executor = new AgentExecutor({ controller: c, providers: { fake: t.provider, ...o.providers }, permissions, capabilities, thermal, stagingRoot: join(root, "staging"), agents, overrides: o.overrides, stopGraceMs: o.stopGraceMs });
  const runner = o.runner ?? sandboxRunner(sandbox, capabilities);
  const evidence = o.evidence === false ? undefined : new EvidenceStore(c.store, join(root, "evidence"));
  const loop = new WorkflowLoop({ controller: c, executor, runner, capabilities, dataDir: join(root, "engine"), owner: o.owner, leaseMs: o.leaseMs, evidence });
  const grant = (executionId, workspaceId, path) => {
    for (const a of agents) for (const capability of ["filesystem.read", "filesystem.write"]) permissions.decide({ workspaceId, agentId: a.id, capability, resourceScope: path, runId: executionId }, "allow_run");
  };
  const start = (more = {}) => {
    const id = loop.startRun({ workspaceId: more.workspaceId ?? "w", workspacePath: ws, requirement: more.requirement ?? p.requirement, model: "scripted", provider: "fake", budget: more.budget, smoke: more.smoke ?? "MODULE_IMPORT", config: { sdd: "light", ...more.config } });
    if (more.grant !== false) grant(id, more.workspaceId ?? "w", ws);
    return id;
  };
  return { root, dbPath, ws, evidence, c, loop, executor, permissions, grant, start, calls: t.calls, clock, roles: () => t.calls.map((x) => (x.task ? `${x.role}:${x.task}` : x.role)) };
}
