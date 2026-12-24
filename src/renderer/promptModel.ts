import type { PromptEntry, PromptSource } from "../shared";

// Pure helpers of the prompt history screen: filtering, grouping by day.

export interface PromptFilter { q: string; session: string; source: PromptSource | "all"; branch: string }
export const NO_FILTER: PromptFilter = { q: "", session: "all", source: "all", branch: "all" };

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

export function filterPrompts(all: PromptEntry[], f: PromptFilter): PromptEntry[] {
  const q = norm(f.q.trim());
  return all.filter((p) => {
    if (f.session !== "all" && p.sessionId !== f.session) return false;
    if (f.source !== "all" && p.source !== f.source) return false;
    if (f.branch !== "all" && p.branch !== f.branch) return false;
    if (q && !norm(`${p.text} ${p.sessionTitle} ${p.branch ?? ""} ${p.worktree ?? ""}`).includes(q)) return false;
    return true;
  });
}

/** Local calendar day of a prompt (YYYY-MM-DD), the grouping key. */
export const dayOf = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function groupByDay(list: PromptEntry[]): { day: string; items: PromptEntry[] }[] {
  const out: { day: string; items: PromptEntry[] }[] = [];
  for (const p of list) {
    const day = dayOf(p.time);
    const last = out[out.length - 1];
    if (last?.day === day) last.items.push(p);
    else out.push({ day, items: [p] });
  }
  return out;
}

export const fmtDuration = (ms: number | null): string => {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

export const fmtTokens = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : String(n));

export const SOURCE_LABEL: Record<PromptSource, string> = { typed: "escrito", suggestion: "sugerencia aceptada", queued: "en cola", command: "comando", other: "otro" };
