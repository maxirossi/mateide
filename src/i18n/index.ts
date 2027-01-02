// Interface language. The Spanish text is the key: `t("Abrir repo…")` returns it as is in Spanish (the default) and looks up the
// English dictionary otherwise; a missing entry falls back to Spanish. Call `t` when rendering or when building a message, never
// at module level, or the text stays in whatever language was active at import time.
import shell from "./en/shell.ts";
import panels from "./en/panels.ts";
import work from "./en/work.ts";
import tools from "./en/tools.ts";
import backend from "./en/backend.ts";
import autonomous from "./en/autonomous.ts";
import execution from "./en/execution.ts";
import graph from "./en/graph.ts";

export type Lang = "es" | "en";

const EN: Record<string, string> = { ...shell, ...panels, ...work, ...tools, ...backend, ...autonomous, ...execution, ...graph };
const listeners = new Set<() => void>();
let lang: Lang = "es";

export const toLang = (v: unknown): Lang => (v === "en" ? "en" : "es");
export const getLang = (): Lang => lang;
export const locale = (): string => (lang === "en" ? "en-US" : "es-AR-u-hc-h23");

export function setLang(next: Lang): void {
  if (next === lang) return;
  lang = next;
  listeners.forEach((l) => l());
}

export function subscribeLang(l: () => void): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}

/** `vars` fills `{name}` placeholders, so each sentence stays whole in the dictionary. */
export function t(es: string, vars?: Record<string, string | number>): string {
  const s = lang === "en" ? (EN[es] ?? es) : es;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}
