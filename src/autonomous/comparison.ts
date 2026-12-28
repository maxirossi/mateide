// How two executions differ. What both inherited from their common ancestor is counted once, apart; each side only adds
// what it did itself. Anything that was not recorded reads UNKNOWN, never zero.
import { lineage, rows } from "./lineage.ts";
import type { ExecutionController } from "./execution.ts";
import type { Invocation } from "./ledger.ts";
import { Provenance } from "./provenance.ts";
import { TechnicalDecisions } from "./registry.ts";
import { compare as compareRevisions } from "./revision.ts";

export interface Consumption {
  invocations: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; durationMs: number; corrections: number;
  /** Invocations that reported no usage or duration: the sums above do not include them. */
  unknownUsage: number; unknownDuration: number;
}
export interface Difference { key: string; a: string[]; b: string[] }
type Keyed = Map<string, Set<string>>;

export function compareExecutions(c: ExecutionController, a: string, b: string) {
  const provenance = new Provenance(c);
  const decisions = new TechnicalDecisions(c.store);
  const visible = (id: string) => new Map<string, Invocation>(lineage(c.store, id).flatMap((l) => c.ledger.invocations(l.executionId).filter((i) => !l.invocations || l.invocations.has(i.invocationId))).map((i) => [i.invocationId, i]));
  const [va, vb] = [visible(a), visible(b)];
  const shared = [...va.values()].filter((i) => vb.has(i.invocationId));
  const own = (mine: Map<string, Invocation>, other: Map<string, Invocation>) => [...mine.values()].filter((i) => !other.has(i.invocationId));

  const consumption = (list: Invocation[]): Consumption => {
    const total = { invocations: list.length, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0, corrections: list.filter((i) => i.role === "debugger").length, unknownUsage: 0, unknownDuration: 0 };
    for (const i of list) {
      if (!i.usage || (i.usage.input === null && i.usage.output === null)) total.unknownUsage++;
      total.inputTokens += i.usage?.input ?? 0;
      total.outputTokens += i.usage?.output ?? 0;
      total.cacheReadTokens += i.usage?.cacheRead ?? 0;
      total.cacheWriteTokens += i.usage?.cacheWrite ?? 0;
      const ms = provenance.snapshot(i.invocationId)?.durationMs ?? (i.endedAt ? Date.parse(i.endedAt) - Date.parse(i.startedAt) : null);
      if (ms === null) total.unknownDuration++;
      else total.durationMs += ms;
    }
    return total;
  };

  const collect = (entries: [string, string][]): Keyed => {
    const out: Keyed = new Map();
    for (const [key, value] of entries) out.set(key, (out.get(key) ?? new Set()).add(value));
    return out;
  };
  const differ = (x: Keyed, y: Keyed): Difference[] =>
    [...new Set([...x.keys(), ...y.keys()])].sort().map((key) => ({ key, a: [...(x.get(key) ?? [])].sort(), b: [...(y.get(key) ?? [])].sort() })).filter((d) => d.a.join() !== d.b.join());

  const side = (executionId: string, list: Invocation[]) => {
    const snaps = list.map((i) => ({ i, s: provenance.snapshot(i.invocationId), key: `${i.agentId}:${i.taskId ?? "-"}` }));
    const by = (value: (x: (typeof snaps)[number]) => string | null | undefined) => collect(snaps.map((x) => [x.key, value(x) ?? "UNKNOWN"]));
    const head = (rows(c.store, "SELECT head_revision FROM ai_runs WHERE id = ?", executionId)[0]?.head_revision ?? null) as string | null;
    const config = snaps.flatMap((x) => (["generationParameters", "toolsHash", "permissionsHash", "providerConfigHash", "validationPolicyHash", "sharedContractHash"] as const)
      .map((k): [string, string] => [`${x.key} ${k}`, x.s?.[k] === null || x.s?.[k] === undefined ? "UNKNOWN" : JSON.stringify(x.s[k])]));
    return {
      head,
      agents: by((x) => x.s && `v${x.s.agentVersion} ${x.s.agentDefinitionHash}`),
      effectivePrompts: by((x) => x.s?.effectivePromptHash),
      systemPrompts: by((x) => x.s?.systemPromptHash),
      templates: by((x) => x.s?.promptTemplateHash),
      models: collect(snaps.map((x) => [x.key, `${x.i.provider}/${x.i.model}${x.s?.modelVersion ? `@${x.s.modelVersion}` : ""}`])),
      configuration: collect(config),
      decisions: collect(decisions.list(executionId).map((d) => [`${d.category} ${d.title}`, `${d.status}: ${d.decision}`])),
      findings: collect(c.findings.list(executionId).map((f) => [f.fingerprint, f.status])),
      tests: collect([...rows(c.store, "SELECT v.suite_id, v.outcome FROM ai_test_results v JOIN ai_runs r ON r.id = v.run_id AND r.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ? AND v.suite_id IS NOT NULL ORDER BY v.rowid", executionId, head)
        .reduce((latest, r) => latest.set(String(r.suite_id), String(r.outcome)), new Map<string, string>())]),
    };
  };
  const [ownA, ownB] = [own(va, vb), own(vb, va)];
  const [x, y] = [side(a, ownA), side(b, ownB)];
  const revision = (id: string, head: string | null) => (head ? c.ledger.revision(id, head) : null);
  const [ra, rb] = [revision(a, x.head), revision(b, y.head)];
  // The nearest execution both come from (one of them, when it is the parent of the other).
  const chain = lineage(c.store, b).map((l) => l.executionId);
  const commonAncestor = lineage(c.store, a).map((l) => l.executionId).find((id) => chain.includes(id)) ?? null;
  // Each side lists what it can see and the other cannot, whichever of the two is the parent.
  const seen = (id: string) => new Map(lineage(c.store, id).flatMap((l) => rows(c.store, "SELECT id, action, instructions, scope FROM ai_interventions WHERE run_id = ? ORDER BY rowid", l.executionId).filter((r) => !l.interventions || l.interventions.has(String(r.id))))
    .map((r) => [String(r.id), { id: String(r.id), action: String(r.action), scope: String(r.scope ?? "REMAINING_EXECUTION"), instructions: String(r.instructions) }]));
  const [ia, ib] = [seen(a), seen(b)];
  const only = (mine: typeof ia, other: typeof ia) => [...mine.values()].filter((i) => !other.has(i.id));
  return {
    commonAncestor,
    revisions: { a: x.head, b: y.head, files: ra && rb ? compareRevisions(ra, rb) : null },
    agents: differ(x.agents, y.agents),
    effectivePrompts: differ(x.effectivePrompts, y.effectivePrompts),
    systemPrompts: differ(x.systemPrompts, y.systemPrompts),
    templates: differ(x.templates, y.templates),
    models: differ(x.models, y.models),
    configuration: differ(x.configuration, y.configuration),
    decisions: differ(x.decisions, y.decisions),
    findings: differ(x.findings, y.findings),
    tests: differ(x.tests, y.tests),
    interventions: { a: only(ia, ib), b: only(ib, ia) },
    consumption: { inherited: consumption(shared), a: consumption(ownA), b: consumption(ownB) },
    withoutSnapshot: { a: ownA.filter((i) => !provenance.snapshot(i.invocationId)).length, b: ownB.filter((i) => !provenance.snapshot(i.invocationId)).length },
  };
}
