import { t } from "../i18n/index.ts";
import { CONTEXT_VERY_HIGH, scrub } from "./events";
import type { NotificationEvent, NotificationKind } from "./types";

// What a notification says. One builder for the desktop notification and the in-app toast, so a person never sees more in one than the
// other. By default: project name, agent label and counts only. The optional preview adds a short scrubbed excerpt of a QUESTION
// (never of an error). Nothing here includes a path, a stack trace, an environment variable or any transcript text beyond that excerpt.

export interface Content { title: string; body: string }

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? t("proyecto");
const alts = (n: number) => (n === 1 ? t("1 alternativa") : t("{n} alternativas", { n }));
const uniq = <T,>(xs: (T | undefined)[]): T[] => [...new Set(xs.filter((x): x is T => x !== undefined))];
const join = (parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");

export function contentFor(kind: NotificationKind | "summary", events: NotificationEvent[], preview: boolean, extra?: string): Content {
  const n = events.length;
  const e = events[0];
  const project = e ? base(e.repo) : "";
  const agents = uniq(events.map((x) => x.agentLabel));
  switch (kind) {
    case "decision":
      return { title: n === 1 ? t("Decisión pendiente") : t("{n} decisiones pendientes", { n }), body: join([project, agents[0] && t("agente {name}", { name: agents[0] }), n === 1 && e.alternatives ? alts(e.alternatives) : undefined, preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "decision-reminder":
      return { title: n === 1 ? t("Decisión pospuesta: vuelve a requerir tu atención") : t("{n} decisiones pospuestas vuelven a requerir tu atención", { n }), body: join([project, agents[0] && agents[0] !== "—" && t("agente {name}", { name: agents[0] }), n === 1 && e.alternatives ? alts(e.alternatives) : undefined, e?.confidence === "inferred" && t("posible pregunta, no confirmada"), preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "possible-question":
      return { title: n === 1 ? t("Posible pregunta (inferida)") : t("{n} posibles preguntas (inferidas)", { n }), body: join([project, agents[0] && t("agente {name}", { name: agents[0] }), t("no confirmada"), preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "error":
      return { title: n === 1 ? t("Error de ejecución") : t("{n} errores de ejecución", { n }), body: join([project, agents[0] && t("agente {name}", { name: agents[0] }), t("falló la ejecución del agente")]) };
    case "run-finished":
      return { title: n === 1 ? t("Ejecución finalizada") : t("{n} ejecuciones finalizadas", { n }), body: join([project, t("el estado oficial de la tarea no cambió")]) };
    case "context-high": return { title: e?.contextTokens && e.contextTokens >= CONTEXT_VERY_HIGH ? t("Contexto muy largo en una sesión") : t("Contexto largo en una sesión"), body: join([project, e?.contextTokens ? `~${Math.round(e.contextTokens / 1000)}k tokens` : undefined, t("conviene cerrarla y seguir en una nueva con un resumen (/compact o un handoff)")]) };
    case "info-session": return { title: n === 1 ? t("Sesión iniciada") : t("{n} sesiones iniciadas", { n }), body: project };
    case "info-agent": return { title: n === 1 ? t("Agente iniciado") : t("{n} agentes iniciados", { n }), body: join([project, agents[0]]) };
    case "info-resolved": return { title: n === 1 ? t("Pregunta resuelta") : t("{n} preguntas resueltas", { n }), body: project };
    case "summary": return { title: t("Novedades mientras no molestabas"), body: extra ?? "" };
  }
}

/** The preview excerpt is scrubbed again at the last moment, so nothing that reached an event un-scrubbed can leave through here. */
export const safePreview = (t: string | undefined): string | undefined => (t ? scrub(t) : undefined);
