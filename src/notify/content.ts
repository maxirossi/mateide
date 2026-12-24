import { CONTEXT_VERY_HIGH, scrub } from "./events";
import type { NotificationEvent, NotificationKind } from "./types";

// What a notification says. One builder for the desktop notification and the in-app toast, so a person never sees more in one than the
// other. By default: project name, agent label and counts only. The optional preview adds a short scrubbed excerpt of a QUESTION
// (never of an error). Nothing here includes a path, a stack trace, an environment variable or any transcript text beyond that excerpt.

export interface Content { title: string; body: string }

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? "proyecto";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const uniq = <T,>(xs: (T | undefined)[]): T[] => [...new Set(xs.filter((x): x is T => x !== undefined))];
const join = (parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");

export function contentFor(kind: NotificationKind | "summary", events: NotificationEvent[], preview: boolean, extra?: string): Content {
  const n = events.length;
  const e = events[0];
  const project = e ? base(e.repo) : "";
  const agents = uniq(events.map((x) => x.agentLabel));
  switch (kind) {
    case "decision":
      return { title: n === 1 ? "Decisión pendiente" : `${n} decisiones pendientes`, body: join([project, agents[0] && `agente ${agents[0]}`, n === 1 && e.alternatives ? plural(e.alternatives, "alternativa", "alternativas") : undefined, preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "decision-reminder":
      return { title: n === 1 ? "Decisión pospuesta: vuelve a requerir tu atención" : `${n} decisiones pospuestas vuelven a requerir tu atención`, body: join([project, agents[0] && agents[0] !== "—" && `agente ${agents[0]}`, n === 1 && e.alternatives ? plural(e.alternatives, "alternativa", "alternativas") : undefined, e?.confidence === "inferred" && "posible pregunta, no confirmada", preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "possible-question":
      return { title: n === 1 ? "Posible pregunta (inferida)" : `${n} posibles preguntas (inferidas)`, body: join([project, agents[0] && `agente ${agents[0]}`, "no confirmada", preview && n === 1 && e.preview ? `«${e.preview}»` : undefined]) };
    case "error":
      return { title: n === 1 ? "Error de ejecución" : `${n} errores de ejecución`, body: join([project, agents[0] && `agente ${agents[0]}`, "falló la ejecución del agente"]) };
    case "run-finished":
      return { title: n === 1 ? "Ejecución finalizada" : `${n} ejecuciones finalizadas`, body: join([project, "el estado oficial de la tarea no cambió"]) };
    case "context-high": return { title: e?.contextTokens && e.contextTokens >= CONTEXT_VERY_HIGH ? "Contexto muy largo en una sesión" : "Contexto largo en una sesión", body: join([project, e?.contextTokens ? `~${Math.round(e.contextTokens / 1000)}k tokens` : undefined, "conviene cerrarla y seguir en una nueva con un resumen (/compact o un handoff)"]) };
    case "info-session": return { title: n === 1 ? "Sesión iniciada" : `${n} sesiones iniciadas`, body: project };
    case "info-agent": return { title: n === 1 ? "Agente iniciado" : `${n} agentes iniciados`, body: join([project, agents[0]]) };
    case "info-resolved": return { title: n === 1 ? "Pregunta resuelta" : `${n} preguntas resueltas`, body: project };
    case "summary": return { title: "Novedades mientras no molestabas", body: extra ?? "" };
  }
}

/** The preview excerpt is scrubbed again at the last moment, so nothing that reached an event un-scrubbed can leave through here. */
export const safePreview = (t: string | undefined): string | undefined => (t ? scrub(t) : undefined);
