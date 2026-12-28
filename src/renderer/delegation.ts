import type { DelegationReason, TraceEvent } from "../shared";
import { t } from "../i18n/index.ts";

export const REASON_LABEL: Record<DelegationReason, string> = {
  get exploration() { return t("Exploración"); },
  get "parallel-writers"() { return t("Lanzado en paralelo"); },
  get verifier() { return t("Verificador"); },
  get unclear() { return t("Delegación individual"); },
};

export const REASON_HINT: Record<DelegationReason, string> = {
  get exploration() { return t("El nombre del agente indica lectura o análisis (explore, research, analyst, help…): investiga y devuelve un resumen."); },
  get "parallel-writers"() { return t("Se lanzó junto a otras delegaciones en el mismo turno (dentro de 5 s). No implica que escriba código."); },
  get verifier() { return t("El nombre del agente indica revisión, QA, auditoría o seguridad."); },
  get unclear() { return t("Se lanzó solo, sin otras delegaciones en el turno, y su nombre no es de revisión ni de exploración. Es el caso normal de delegar una tarea puntual."); },
};

export const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const fmtDuration = (ms: number | null) => (ms === null ? "" : ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`);

export const agentTokens = (e: TraceEvent) => (e.agent ? e.agent.inputTokens + e.agent.outputTokens + e.agent.cacheReadTokens + e.agent.cacheWriteTokens : 0);

const OUTLIER_FACTOR = 2;
const OUTLIER_MIN_TOKENS = 20_000;

/** Delegations whose tokens exceed 2x the session median (and a floor), to spot the expensive ones. */
export function outliers(events: TraceEvent[]): Set<TraceEvent> {
  const agents = events.filter((e) => e.kind === "agent");
  const sorted = agents.map(agentTokens).sort((a, b) => a - b);
  if (sorted.length < 3) return new Set();
  const median = sorted[Math.floor(sorted.length / 2)];
  return new Set(agents.filter((e) => agentTokens(e) > Math.max(median * OUTLIER_FACTOR, OUTLIER_MIN_TOKENS)));
}
