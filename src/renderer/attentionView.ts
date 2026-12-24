import type { Attention, ObservedSession } from "../shared";
import { t } from "../i18n/index.ts";

// Presentation rules for "this session needs a person". Pure (no React), so they can be tested. Nothing here answers, focuses or
// changes anything: it only decides what to show and how sure the screen is allowed to sound.

export const isPending = (a: Attention): boolean => a.status === "pending";

/** The pending requests of a session, the longest wait first. */
export const pendingOf = (s: ObservedSession): Attention[] => s.attention.filter(isPending).sort((a, b) => a.eventAt - b.eventAt);

export const needsPerson = (s: ObservedSession): boolean => s.attention.some(isPending);

/** Sessions that need a person (a count of sessions, not of questions). */
export const sessionsNeedingAttention = (sessions: ObservedSession[]): ObservedSession[] => sessions.filter(needsPerson);

export const forAgent = (s: ObservedSession, agentId: string): Attention[] => s.attention.filter((a) => a.agentId === agentId);

/** What the badge says. A free-text detection is always "possible"; only observed evidence is allowed to say "waiting". */
export function attentionLabel(a: Attention): string {
  if (a.kind === "possible-question") return t("Posible pregunta");
  if (a.kind === "permission-request") return a.confidence === "confirmed" ? t("Esperando permiso") : t("Posible permiso");
  if (a.kind === "approval-request") return t("Esperando aprobación");
  if (a.kind === "structured-question") return t("Esperando decisión");
  return t("Requiere atención");
}

export const CONFIDENCE_LABEL: Record<Attention["confidence"], string> = { get confirmed() { return t("Confirmado"); }, get inferred() { return t("Inferido"); }, get unknown() { return t("Sin confirmar"); } };

export const STATUS_LABEL: Record<Attention["status"], string> = { get pending() { return t("Pendiente"); }, get resolved() { return t("Respondida"); }, get cancelled() { return t("Cancelada"); }, get superseded() { return t("Reemplazada"); }, get unknown() { return t("Estado desconocido"); } };

export function waitText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return t("menos de 1 min");
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${String(m % 60).padStart(2, "0")} min` : `${Math.floor(h / 24)} d`;
}

/** Sorting key: sessions that wait for a person come first, the one waiting longest on top. */
export const attentionRank = (s: ObservedSession): number => {
  const p = pendingOf(s);
  return p.length === 0 ? Number.POSITIVE_INFINITY : p[0].eventAt;
};

/** One line of the question, for the row: the first question as asked, or the last paragraph of a closing message. */
export function previewOf(a: Attention, max = 110): string {
  const raw = a.questions[0]?.text || a.excerpt.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).at(-1) || "";
  const t = raw.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
