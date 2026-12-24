import { t } from "../i18n/index.ts";
import type { ObservedSession } from "../shared";
import type { NavTarget, NotificationEvent } from "./types";

// Where a click on a notification goes. Pure: it only decides and validates; the app performs the navigation. Nothing here runs a command,
// resumes a session, writes to a terminal, answers a question or changes a status.

export type Nav =
  | { ok: true; target: NavTarget }
  /** The notification belongs to another project: the person must choose to switch. */
  | { ok: false; reason: "other-project"; repo: string; message: string }
  | { ok: false; reason: "missing"; message: string };

export interface NavContext { root: string | null; sessions: ObservedSession[] }

const gone = (message: string): Nav => ({ ok: false, reason: "missing", message });

export function navigationFor(e: NotificationEvent, ctx: NavContext): Nav {
  if (e.repo !== ctx.root) return { ok: false, reason: "other-project", repo: e.repo, message: t("Esta novedad es de otro proyecto. Cambiar de proyecto es una acción tuya: no se hace sola.") };
  switch (e.kind) {
    case "decision-reminder": return e.decisionId ? { ok: true, target: { section: "decisions", decision: e.decisionId } } : gone(t("La decisión ya no existe."));
    case "decision":
    case "possible-question":
    case "info-resolved": {
      const s = ctx.sessions.find((x) => x.key === e.sessionKey);
      if (!s) return gone(t("La sesión ya no se está observando."));
      const a = s.attention.find((x) => x.id === e.attentionId);
      return a ? { ok: true, target: { section: "mission", attention: a.id } } : { ok: true, target: { section: "mission", session: s.key } };
    }
    case "context-high":
    case "error": {
      const s = ctx.sessions.find((x) => x.key === e.sessionKey);
      if (!s) return gone(t("La sesión ya no se está observando."));
      return { ok: true, target: { section: "live", session: s.key, agent: s.agents.some((a) => a.id === e.agentId) ? e.agentId ?? null : null } };
    }
    case "run-finished":
    case "info-session":
    case "info-agent": {
      const s = ctx.sessions.find((x) => x.key === e.sessionKey);
      return s ? { ok: true, target: { section: "mission", session: s.key } } : gone(t("La sesión ya no se está observando."));
    }
  }
}

/** The state an item has NOW, for the notification centre: read from live data, never stored, never changed by marking it read. */
export function currentStatus(e: NotificationEvent, ctx: NavContext): string {
  switch (e.kind) {
    case "decision":
    case "possible-question": {
      const a = ctx.sessions.find((x) => x.key === e.sessionKey)?.attention.find((x) => x.id === e.attentionId);
      if (!a) return t("ya no se observa");
      return a.status === "pending" ? t("pendiente") : a.status === "resolved" ? t("respondida") : a.status === "cancelled" ? t("cancelada") : a.status === "superseded" ? t("reemplazada") : t("cerrada");
    }
    case "error": {
      const a = ctx.sessions.find((x) => x.key === e.sessionKey)?.agents.find((x) => x.id === e.agentId);
      return a ? (a.state === "failed" ? t("con error") : a.state) : t("ya no se observa");
    }
    case "run-finished": {
      const s = ctx.sessions.find((x) => x.key === e.sessionKey);
      return s ? (s.state === "running" ? t("volvió a ejecutarse") : t("terminó")) : t("ya no se observa");
    }
    default: return "—";
  }
}
