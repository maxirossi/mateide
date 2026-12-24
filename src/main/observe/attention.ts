import type { Attention, AttentionQuestion, AttentionStatus } from "../../shared";
import { clip } from "../transcript";
import { detectQuestion, type QuestionConfig } from "./question";
import { turnEnded, type AskRec, type ClosingRec, type FileAcc } from "./reduce";
import { t as tr } from "../../i18n/index.ts";

// From the facts the reducer kept (waiting tool calls with their results, the closing of the last assistant message, who wrote
// what after it) to the requests for a person's attention. Pure. Three rules run through it:
//  - Evidence decides, activity does not. A question is only "resolved" by a result for its tool call (structured) or a message from
//    the person after it (free text); other activity after it makes it "superseded", never "resolved".
//  - Free text is always inferred. When the evidence is thin there is no alert.
//  - Nothing here knows about permissions: the transcript records the decision after the fact, not the wait (see docs/OBSERVE.md).

export interface AttentionConfig {
  /** Waiting tools that count as an approval request. Off by default: there is no real transcript sample of one yet. */
  approvalTools: string[];
  question: Partial<QuestionConfig>;
  /** A closed request stays visible this long after it was closed. */
  keepClosedMs: number;
  /** Switch the free-text detector off entirely. */
  freeText: boolean;
}

export const DEFAULT_ATTENTION_CONFIG: AttentionConfig = { approvalTools: [], question: {}, keepClosedMs: 30 * 60_000, freeText: true };

export interface AgentAttentionInput {
  sessionKey: string;
  agentId: string;
  kind: "main" | "subagent";
  /** The launching agent, only when it was observed. */
  parentAgentId: string | null;
  acc: FileAcc;
  /** When the person-facing wait started being seen by Mate (kept by the caller across rebuilds). */
  detected: (id: string, eventAt: number) => number;
  processEnded: boolean;
  now: number;
}

/** 32-bit FNV-1a: a short stable id (the inputs are already unique strings). */
function shortId(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `att-${h.toString(16).padStart(8, "0")}`;
}

function structured(i: AgentAttentionInput, a: AskRec, cfg: AttentionConfig): Attention | null {
  const approval = a.tool !== "AskUserQuestion";
  if (approval && !cfg.approvalTools.includes(a.tool)) return null;
  const acc = i.acc;
  let status: AttentionStatus;
  let closedAt: number | null = a.closedAt || null;
  let source: string;
  if (a.status === "resolved") {
    status = "resolved";
    source = tr("Hay un resultado para la llamada a la herramienta (respondida).");
  } else if (a.status === "cancelled") {
    status = "cancelled";
    source = tr("El resultado de la herramienta indica que no se respondió (cancelada o rechazada).");
  } else if (a.status === "unknown") {
    status = "unknown";
    closedAt = null;
    source = tr("La llamada quedó antes de un salto en un transcript largo y no se vio su resultado: no se puede saber si sigue pendiente.");
  } else if (acc.humanSeq > a.seq) {
    status = "superseded";
    closedAt = acc.humanAt || null;
    source = tr("Hay un mensaje del usuario posterior, sin resultado para esta llamada.");
  } else if (acc.msgGen > a.gen) {
    status = "superseded";
    closedAt = acc.msgGenAt || null;
    source = tr("El agente siguió con otro mensaje sin que se vea un resultado para esta llamada.");
  } else {
    status = "pending";
    source = approval ? tr("Llamada a {tool} sin resultado: espera la aprobación de una persona.", { tool: a.tool }) : tr("Llamada a AskUserQuestion sin resultado: espera la respuesta de una persona.");
  }
  const id = shortId(`${i.sessionKey}|${i.agentId}|${a.id}`);
  return {
    id,
    kind: approval ? "approval-request" : "structured-question",
    status,
    confidence: status === "unknown" ? "unknown" : "confirmed",
    sessionKey: i.sessionKey,
    agentId: i.agentId,
    parentAgentId: i.parentAgentId,
    toolUseId: a.id,
    messageId: a.messageId || null,
    eventAt: a.at,
    detectedAt: i.detected(id, a.at),
    closedAt,
    source,
    questions: a.questions,
    excerpt: clip(a.questions[0]?.text ?? "", 300),
    alternatives: [],
    processEnded: i.processEnded,
  };
}

function freeText(i: AgentAttentionInput, cfg: AttentionConfig, c: ClosingRec | null): Attention | null {
  const acc = i.acc;
  // A subagent's closing text goes to the agent that launched it as a result, not to the person. Without an observed parent
  // we cannot tell, and the rule is: no evidence, no alert.
  if (!cfg.freeText || i.kind !== "main" || !c || c.toolUse || !c.text.trim()) return null;
  const last = c.seq === acc.convSeq;
  if (!(c.endTurn || (last && turnEnded(acc)))) return null;
  if (c.detLen !== c.text.length) {
    c.det = detectQuestion(c.text, cfg.question);
    c.detLen = c.text.length;
  }
  const det = c.det;
  if (!det) return null;
  let status: AttentionStatus;
  let closedAt: number | null = null;
  let source: string;
  if (last) {
    status = "pending";
    source = tr("Inferido del cierre del turno ({v}); no hay mensajes posteriores.", { v: det.tags.join(", ") });
  } else if (acc.humanSeq > c.seq) {
    status = "resolved";
    closedAt = acc.humanAt || null;
    source = tr("Hay un mensaje del usuario después de esa pregunta.");
  } else if (acc.interruptSeq > c.seq) {
    status = "cancelled";
    closedAt = acc.interruptedAt || null;
    source = tr("El usuario interrumpió después de esa pregunta.");
  } else {
    status = "superseded";
    closedAt = acc.msgGenAt || null;
    source = tr("El agente siguió trabajando después, sin un mensaje del usuario.");
  }
  const id = shortId(`${i.sessionKey}|${i.agentId}|${c.uuid || c.messageId || c.at}`);
  return {
    id,
    kind: "possible-question",
    status,
    confidence: "inferred",
    sessionKey: i.sessionKey,
    agentId: i.agentId,
    parentAgentId: i.parentAgentId,
    toolUseId: null,
    messageId: c.messageId || null,
    eventAt: c.at,
    detectedAt: i.detected(id, c.at),
    closedAt,
    source,
    questions: [],
    excerpt: clip(det.closing, 1200),
    alternatives: det.alternatives,
    processEnded: i.processEnded,
  };
}

/** Everything one agent's transcript says about requests for attention. */
export function attentionOfAgent(i: AgentAttentionInput, cfg: AttentionConfig = DEFAULT_ATTENTION_CONFIG): Attention[] {
  const out: Attention[] = [];
  for (const a of i.acc.asks.values()) {
    const x = structured(i, a, cfg);
    if (x) out.push(x);
  }
  for (const c of [i.acc.prevClosing, i.acc.closing]) {
    const t = freeText(i, cfg, c);
    if (t) out.push(t);
  }
  return out;
}

const flat = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

/**
 * One session's list: per agent, every pending request, else the latest closed one while it is recent. An inferred request is
 * dropped when a structured one pending in the same session already carries the same question (a relayed question counts once).
 */
export function pickAttention(all: Attention[], now: number, cfg: AttentionConfig = DEFAULT_ATTENTION_CONFIG): Attention[] {
  const byAgent = new Map<string, Attention[]>();
  for (const a of all) (byAgent.get(a.agentId) ?? byAgent.set(a.agentId, []).get(a.agentId)!).push(a);
  let kept: Attention[] = [];
  for (const list of byAgent.values()) {
    const pending = list.filter((a) => a.status === "pending");
    if (pending.length > 0) kept.push(...pending);
    else {
      const latest = [...list].sort((a, b) => b.eventAt - a.eventAt)[0];
      if (latest.status === "unknown" || now - (latest.closedAt ?? latest.eventAt) <= cfg.keepClosedMs) kept.push(latest);
    }
  }
  const asked = kept.filter((a) => a.kind !== "possible-question" && a.status === "pending").flatMap((a) => a.questions.map((q) => flat(q.text))).filter((t) => t.length > 12);
  kept = kept.filter((a) => a.kind !== "possible-question" || a.status !== "pending" || !asked.some((t) => flat(a.excerpt).includes(t)));
  return kept.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || a.eventAt - b.eventAt || a.id.localeCompare(b.id)).slice(0, 6);
}

export type { AttentionQuestion };
