import type { TokenBuckets, UsageSession } from "../shared";
import { t } from "../i18n/index.ts";

// Pure arithmetic over the usage report: totals, groupings and the warnings worth a look. No I/O.

export const zero = (): TokenBuckets => ({ input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, messages: 0 });

export function add(a: TokenBuckets, b: TokenBuckets): TokenBuckets {
  return { input: a.input + b.input, output: a.output + b.output, thinking: a.thinking + b.thinking, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, messages: a.messages + b.messages };
}

/** Everything the API processed or produced: fresh input, output and both directions of the cache. */
export const grand = (t: TokenBuckets): number => t.input + t.output + t.cacheRead + t.cacheWrite;

/** Conversation plus its subagents. */
export function sessionTotal(s: UsageSession): TokenBuckets {
  return s.agents.reduce((acc, a) => add(acc, a.tokens), s.own);
}

export const agentsTotal = (s: UsageSession): TokenBuckets => s.agents.reduce((acc, a) => add(acc, a.tokens), zero());

/** Share of the prompt served from cache (0..1); null when there was no prompt traffic. */
export function cacheHit(t: TokenBuckets): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  return prompt === 0 ? null : t.cacheRead / prompt;
}

export type Period = "7d" | "30d" | "all";

export function inPeriod(s: UsageSession, period: Period, now = Date.now()): boolean {
  if (period === "all") return true;
  const t = Date.parse(s.endedAt);
  return Number.isFinite(t) && now - t <= (period === "7d" ? 7 : 30) * 86_400_000;
}

export function groupSum<T>(items: T[], key: (x: T) => string[], tokens: (x: T) => TokenBuckets): { key: string; tokens: TokenBuckets; n: number }[] {
  const m = new Map<string, { key: string; tokens: TokenBuckets; n: number }>();
  for (const x of items) {
    for (const k of new Set(key(x))) {
      const cur = m.get(k) ?? { key: k, tokens: zero(), n: 0 };
      cur.tokens = add(cur.tokens, tokens(x));
      cur.n += 1;
      m.set(k, cur);
    }
  }
  return [...m.values()].sort((a, b) => grand(b.tokens) - grand(a.tokens));
}

export interface UsageWarning { sessionId: string; text: string }

/** Heuristics, not verdicts: each says what was seen so a person can judge it. */
export function warnings(sessions: UsageSession[]): UsageWarning[] {
  const out: UsageWarning[] = [];
  for (const s of sessions) {
    const own = s.own;
    const ag = agentsTotal(s);
    const hit = cacheHit(own);
    if (own.messages >= 20 && hit !== null && hit < 0.8) out.push({ sessionId: s.id, text: t("Solo {pct}% del prompt salió de la cache ({n} respuestas).", { pct: Math.round(hit * 100), n: own.messages }) });
    if (s.agents.length > 0 && grand(ag) > grand(own)) out.push({ sessionId: s.id, text: t("Los {n} subagentes gastaron más ({pct}%) que la conversación principal.", { n: s.agents.length, pct: Math.round((grand(ag) / Math.max(1, grand(own))) * 100) }) });
    if (s.compactions >= 3) out.push({ sessionId: s.id, text: t("{n} compactaciones: el contexto se llenó varias veces.", { n: s.compactions }) });
  }
  return out;
}
