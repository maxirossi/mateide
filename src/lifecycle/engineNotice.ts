// The automatic loop has its own engine and states: this turns the ones worth telling into the same notices.
import { basename } from "node:path";
import type { RunEvent } from "../autonomous/types.ts";
import type { Notice, NotifyKind } from "./manager.ts";

const EVENTS: Record<string, [NotifyKind, string]> = {
  "run.completed": ["completion", "Proyecto completado"],
  "run.failed": ["error", "La ejecución falló"],
  "run.blocked": ["error", "La ejecución quedó bloqueada"],
  "run.interrupted": ["error", "Ejecución interrumpida"],
  "run.paused_usage_limit": ["intervention", "Límite del plan alcanzado"],
  "permission.requested": ["intervention", "Hay un permiso esperando"],
  "thermal.critical": ["error", "Detenido por temperatura"],
};

export function engineNotice(event: RunEvent, workspace: string): Notice | null {
  const hit = EVENTS[event.type];
  if (!hit) return null;
  const detail = event.type === "run.completed" ? `${String(event.data.tests ?? 0)} tests.` : String(event.data.reason ?? event.data.capability ?? "").slice(0, 120);
  return { key: `engine:${event.eventId}`, kind: hit[0], title: `MateIDE — ${hit[1]}`, body: `${basename(workspace)}. ${detail}`.trim(), root: workspace, workflow: `engine:${event.runId}` };
}
