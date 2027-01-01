// Who asked for what, what the hook decided, which agent worked and which declared finding a correction answers.
// A deterministic reading of what is already recorded: it holds no data of its own, and nothing here controls work.
// No prompts, messages, descriptions or paths leave: only codes, times and hashed ids.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionAnalysis } from "../lifecycle/analyze.ts";

export const TRACE_SCHEMA = "mateide.trace";
export const TRACE_VERSION = 1;

export type Certainty = "VERIFIED" | "INFERRED" | "UNKNOWN";
/** `observed`: a hook saw it. `declared`: the orchestrator said so. `reconstructed`: read later from a history. */
export type Provenance = "observed" | "declared" | "reconstructed";
export type NodeKind = "run" | "actor" | "delegation" | "call" | "activation" | "policy" | "finding";
export interface Node { id: string; kind: NodeKind; code: string; session: string | null; at: string | null; provenance: Provenance; data: Record<string, string | null> }
export type Relation = "contains" | "requested" | "launches" | "addressed_to" | "activates" | "decided" | "reported" | "correction_requested" | "verification_of" | "depends_on";
export interface Edge { type: Relation; from: string; to: string; certainty: Certainty; provenance: Provenance; refs: string[] }
export interface Trace { schema: typeof TRACE_SCHEMA; version: typeof TRACE_VERSION; source: "native_state" | "session_history" | "evidence_extract" | "synthetic"; run: string; nodes: Node[]; edges: Edge[]; pending: { finding: string; type: string; call: string; why: string }[] }

export const idOf = (kind: string, ...parts: string[]) => `${kind}:${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 12)}`;
const code = (v: unknown, fallback = "other") => (typeof v === "string" && /^[\w.-]{1,40}$/.test(v) ? v : fallback);
const time = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" && v ? new Date(v).toISOString() : null);

export function builder(source: Trace["source"], run: string) {
  const nodes = new Map<string, Node>();
  const edges = new Map<string, Edge>();
  const pending: Trace["pending"] = [];
  return {
    node: (n: Node) => (nodes.has(n.id) || nodes.set(n.id, n), n.id),
    has: (id: string) => nodes.has(id),
    edge: (e: Edge) => void edges.set(`${e.type} ${e.from} ${e.to}`, e),
    pending,
    done: (): Trace => ({
      schema: TRACE_SCHEMA, version: TRACE_VERSION, source, run,
      nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...edges.values()].sort((a, b) => `${a.type} ${a.from} ${a.to}`.localeCompare(`${b.type} ${b.from} ${b.to}`)),
      pending: pending.sort((a, b) => `${a.finding} ${a.type} ${a.call}`.localeCompare(`${b.finding} ${b.type} ${b.call}`)),
    }),
  };
}

type Row = Record<string, unknown>;

/** The trace of one run of a project, from the hook's database. Read only. */
export function traceRun(root: string, key: string): Trace | null {
  const db = new DatabaseSync(join(root, ".mateide", "native", "state.sqlite"), { readOnly: true });
  try {
    // One read transaction: the hook cannot commit between two of these queries, so they describe the same moment.
    db.exec("PRAGMA busy_timeout = 3000; BEGIN");
    const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
    const run = db.prepare("SELECT * FROM runs WHERE run_key = ?").get(key) as Row | undefined;
    if (!run) return null;
    const runId = Number(run.id);
    const delegations = db.prepare("SELECT * FROM delegations WHERE run_id = ? ORDER BY id").all(runId) as Row[];
    const operations = (table("operations") ? db.prepare("SELECT * FROM operations WHERE run_id = ? ORDER BY session_id, tool_use_id").all(runId) : []) as Row[];
    const decisions = (table("decisions") ? db.prepare("SELECT * FROM decisions WHERE run_id = ? ORDER BY id").all(runId) : []) as Row[];
    const b = builder("native_state", key);
    const scope = (...parts: string[]) => [createHash("sha256").update(root).digest("hex"), key, ...parts];
    const session = (s: unknown) => idOf("session", ...scope(String(s)));
    const runNode = b.node({ id: idOf("run", ...scope()), kind: "run", code: "run", session: null, at: time(run.started_at), provenance: "observed", data: { status: code(run.status) } });
    const actor = (raw: string) => {
      const agent = raw.startsWith("agent:") ? raw.slice(6) : null;
      return b.node({ id: agent ? idOf("actor", ...scope(agent)) : `actor:${raw}`, kind: "actor", code: agent ? "subagent" : code(raw), session: null, at: null, provenance: "observed", data: {} });
    };

    const delegationId = (id: unknown) => idOf("delegation", ...scope(String(id)));
    for (const d of delegations) {
      const task = /^\s*(T\d+)\b/.exec(String(d.task))?.[1] ?? null;
      b.node({ id: delegationId(d.id), kind: "delegation", code: code(d.agent), session: null, at: time(d.started_at), provenance: "observed", data: { task, status: code(d.status), endedAt: time(d.ended_at) } });
      b.edge({ type: "contains", from: runNode, to: delegationId(d.id), certainty: "VERIFIED", provenance: "observed", refs: [delegationId(d.id)] });
    }

    const callOf = new Map<string, string>();
    for (const o of operations) {
      const id = idOf("call", ...scope(String(o.session_id), String(o.tool_use_id)));
      callOf.set(`${o.session_id}\0${o.tool_use_id}`, id);
      // Stages stay apart. Nothing recorded verifies that work is right or that a person accepted it.
      b.node({
        id, kind: "call", code: code(o.tool), session: session(o.session_id), at: time(o.requested_at), provenance: "observed",
        data: { admission: code(o.admission), recipient: code(o.recipient_kind), activity: code(o.activity), answeredAt: time(o.answered_at), endedAt: time(o.ended_at), endSource: o.end_source ? code(o.end_source) : null, technicalOutcome: o.outcome ? code(o.outcome) : null, functionalVerification: null, humanAcceptance: null },
      });
      b.edge({ type: "requested", from: actor(o.caller ? `agent:${o.caller}` : "coordinator"), to: id, certainty: "VERIFIED", provenance: "observed", refs: [id] });
      const target = o.delegation_id && delegations.some((d) => d.id === o.delegation_id) ? delegationId(o.delegation_id) : null;
      if (target) b.edge({ type: o.tool === "SendMessage" ? "addressed_to" : "launches", from: id, to: target, certainty: "VERIFIED", provenance: "observed", refs: [id] });
      if (o.admission === "LAUNCHED" || o.admission === "RESUMED") {
        const act = idOf("activation", ...scope(String(o.session_id), String(o.tool_use_id)));
        b.node({ id: act, kind: "activation", code: o.admission === "LAUNCHED" ? "initial" : "reactivation", session: session(o.session_id), at: time(o.answered_at ?? o.requested_at), provenance: "observed", data: { state: o.activity === "open" ? "open" : "ended", endedAt: time(o.ended_at) } });
        b.edge({ type: "activates", from: id, to: act, certainty: "VERIFIED", provenance: "observed", refs: [id] });
        if (target) b.edge({ type: "contains", from: target, to: act, certainty: "VERIFIED", provenance: "observed", refs: [id] });
      }
    }

    const labelled = new Map<string, string[]>();
    for (const d of decisions) {
      const call = callOf.get(`${d.session_id}\0${d.object}`);
      if (d.kind === "label" && call) labelled.set(String(d.result), [...(labelled.get(String(d.result)) ?? []), call]);
      if (d.kind !== "policy") continue;
      const id = idOf("policy", ...scope(String(d.id)));
      // A refusal that the call outlived is shown as such, never hidden and never taken as a block.
      const ran = d.result === "denied" && operations.some((o) => o.session_id === d.session_id && o.tool_use_id === d.object && o.admission !== "DENIED");
      b.node({ id, kind: "policy", code: d.result === "denied" ? "denied" : "allowed", session: session(d.session_id), at: time(d.at), provenance: "observed", data: { reason: code(d.reason), actor: "hook", effect: ran ? "call_ran_anyway" : null } });
      if (call) b.edge({ type: "decided", from: id, to: call, certainty: "VERIFIED", provenance: "observed", refs: [id, call] });
    }

    // A declaration links two things only when its label names exactly one call of this run.
    const declared = decisions.filter((d) => d.origin === "declared" && d.kind !== "label");
    const findings = new Map<string, { correction: string[]; source: boolean; results: Set<string> }>();
    for (const d of declared) {
      const name = String(d.finding);
      const label = String(d.object);
      const calls = labelled.get(label) ?? [];
      const f = findings.get(name) ?? { correction: [], source: false, results: new Set<string>() };
      findings.set(name, f);
      if (calls.length !== 1) {
        b.pending.push({ finding: name, type: String(d.kind), call: label, why: calls.length ? "label_not_unique" : "call_unknown" });
        continue;
      }
      const call = calls[0];
      const ran = operations.find((o) => callOf.get(`${o.session_id}\0${o.tool_use_id}`) === call)!;
      if (d.kind === "finding") f.source = true;
      if (d.kind === "correction") f.correction.push(call);
      if (d.kind === "verification") {
        // A verdict counts only on a call that ran, ended and is not the correction itself.
        const why = ran.admission !== "LAUNCHED" && ran.admission !== "RESUMED" && ran.admission !== "QUEUED" ? "check_did_not_run" : !ran.ended_at ? "check_not_finished" : declared.some((x) => x.kind === "correction" && x.finding === d.finding && x.object === d.object) ? "check_is_the_correction" : null;
        if (why) {
          b.pending.push({ finding: name, type: "verification", call: label, why });
          continue;
        }
        f.results.add(String(d.result));
      }
    }
    for (const d of declared) {
      const calls = labelled.get(String(d.object)) ?? [];
      const f = findings.get(String(d.finding))!;
      const status = f.results.size > 1 ? "conflicting" : f.results.size === 1 ? `declared_${[...f.results][0]}` : "verification_pending";
      const id = idOf("finding", ...scope(String(d.finding)));
      b.node({ id, kind: "finding", code: code(d.finding), session: null, at: null, provenance: "declared", data: { status, source: f.source ? "declared" : null, humanAcceptance: null } });
      if (calls.length !== 1 || b.pending.some((p) => p.finding === d.finding && p.type === d.kind && p.call === d.object)) continue;
      const type: Relation = d.kind === "finding" ? "reported" : d.kind === "correction" ? "correction_requested" : "verification_of";
      // VERIFIED: that it was declared about that call. Not that the fix works.
      b.edge({ type, from: d.kind === "correction" ? id : calls[0], to: d.kind === "correction" ? calls[0] : id, certainty: "VERIFIED", provenance: "declared", refs: [calls[0]] });
    }
    return b.done();
  } finally {
    db.close();
  }
}

/** The same shape from a transcript already analysed. It has no policy reasons and no declarations: they are not there. */
export function traceSession(a: Pick<SessionAnalysis, "sessionId" | "agents" | "messages">, source: Trace["source"] = "session_history"): Trace {
  const b = builder(source, idOf("session", a.sessionId));
  const session = idOf("session", a.sessionId);
  const coordinator = b.node({ id: "actor:coordinator", kind: "actor", code: "coordinator", session: null, at: null, provenance: "reconstructed", data: {} });
  const call = (toolUseId: string, tool: string, at: number, admission: string) => {
    const id = idOf("call", a.sessionId, toolUseId);
    b.node({ id, kind: "call", code: tool, session, at: time(at), provenance: "reconstructed", data: { admission, functionalVerification: null, humanAcceptance: null } });
    b.edge({ type: "requested", from: coordinator, to: id, certainty: "VERIFIED", provenance: "reconstructed", refs: [id] });
    return id;
  };
  for (const m of a.messages) call(m.id, "SendMessage", m.at, m.admission);
  for (const agent of a.agents) {
    const delegation = idOf("delegation", a.sessionId, agent.toolUseId);
    const launch = call(agent.toolUseId, "Agent", agent.startedAt, agent.denied ? "DENIED" : "LAUNCHED");
    if (agent.denied) continue;
    b.node({ id: delegation, kind: "delegation", code: code(agent.type), session, at: time(agent.startedAt), provenance: "reconstructed", data: { status: code(agent.status) } });
    b.edge({ type: "launches", from: launch, to: delegation, certainty: "VERIFIED", provenance: "reconstructed", refs: [launch] });
    agent.spans.forEach(([from, to], i) => {
      const trigger = agent.triggers[i];
      const from_ = idOf("call", a.sessionId, trigger);
      const act = idOf("activation", a.sessionId, trigger);
      b.node({ id: act, kind: "activation", code: trigger === agent.toolUseId ? "initial" : "reactivation", session, at: time(from), provenance: "reconstructed", data: { state: "ended", endedAt: time(to), reason: null } });
      b.edge({ type: "activates", from: from_, to: act, certainty: "VERIFIED", provenance: "reconstructed", refs: [from_] });
      b.edge({ type: "contains", from: delegation, to: act, certainty: "VERIFIED", provenance: "reconstructed", refs: [from_] });
      if (trigger !== agent.toolUseId) b.edge({ type: "addressed_to", from: from_, to: delegation, certainty: "VERIFIED", provenance: "reconstructed", refs: [from_] });
    });
  }
  return b.done();
}

/** Problems that would make a trace unreadable. Empty when it is well formed. */
export function checkTrace(t: Trace): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const n of t.nodes) {
    if (ids.has(n.id)) out.push(`duplicate id ${n.id}`);
    ids.add(n.id);
  }
  for (const e of t.edges) if (!ids.has(e.from) || !ids.has(e.to)) out.push(`loose end ${e.type} ${e.from} ${e.to}`);
  const text = JSON.stringify(t);
  for (const [what, pattern] of [["path", /\/(home|Users|tmp)\//], ["email", /[\w.]+@[\w-]+\.\w+/], ["call id", /toolu_\w{8}/], ["secret", /\b(sk-|ghp_|AKIA)[\w-]{8}/]] as const) if (pattern.test(text)) out.push(`sensitive: ${what}`);
  return out;
}

/** Mermaid of a trace. Labels are codes only. With `verifiedOnly`, inferred and unknown relations are left out. */
export function toMermaid(t: Trace, verifiedOnly = false): string {
  const edges = t.edges.filter((e) => !verifiedOnly || e.certainty === "VERIFIED");
  const name = (id: string) => id.replace(/\W/g, "_");
  const label = (n: Node) => [n.kind, n.code, n.data.admission, n.data.reason, n.data.status].filter(Boolean).join(" · ");
  const shown = verifiedOnly ? new Set(edges.flatMap((e) => [e.from, e.to])) : new Set(t.nodes.map((n) => n.id));
  return `${["flowchart TD",
    ...t.nodes.filter((n) => shown.has(n.id)).map((n) => `  ${name(n.id)}["${label(n)}"]`),
    ...edges.map((e) => `  ${name(e.from)} ${e.certainty === "VERIFIED" && e.provenance !== "declared" ? "-->" : "-.->"}|${e.type}${e.certainty === "VERIFIED" ? "" : ` ${e.certainty}`}${e.provenance === "declared" ? " declared" : ""}| ${name(e.to)}`)].join("\n")}\n`;
}
