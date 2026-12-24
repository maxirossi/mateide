import { useEffect, useMemo, useState } from "react";
import type { TokenBuckets, UsageReport, UsageSession } from "../shared";
import { add, agentsTotal, cacheHit, grand, groupSum, inPeriod, sessionTotal, warnings, zero, type Period } from "./usageModel";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// Token spend of the Claude Code sessions of this repo, read from the local transcripts. Tokens only: no money figures.

type Tab = "sessions" | "agents" | "models" | "days" | "branches";
const TABS: { id: Tab; label: string }[] = [
  { id: "sessions", label: "Sesiones" },
  { id: "agents", label: "Agentes" },
  { id: "models", label: "Modelos" },
  { id: "days", label: "Días" },
  { id: "branches", label: "Ramas" },
];
const PERIODS: { id: Period; label: string }[] = [
  { id: "7d", label: "7 días" },
  { id: "30d", label: "30 días" },
  { id: "all", label: "Todo" },
];

const fmt = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} G` : n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : String(n));
const pct = (v: number | null): string => (v === null ? "—" : `${Math.round(v * 100)}%`);

function Cells({ t }: { t: TokenBuckets }) {
  return (
    <>
      <td className="num">{fmt(t.input)}</td>
      <td className="num">{fmt(t.output)}</td>
      <td className="num">{fmt(t.cacheRead)}</td>
      <td className="num">{fmt(t.cacheWrite)}</td>
      <td className="num"><b>{fmt(grand(t))}</b></td>
      <td className="num">{pct(cacheHit(t))}</td>
    </>
  );
}

const HEAD = (first: string) => (
  <tr>
    <th>{first}</th>
    <th className="num">{t("Entrada")}</th>
    <th className="num">{t("Salida")}</th>
    <th className="num">{t("Cache lect.")}</th>
    <th className="num">{t("Cache escr.")}</th>
    <th className="num">{t("Total")}</th>
    <th className="num" title={t("Parte del prompt servida desde la cache")}>{t("Hit cache")}</th>
  </tr>
);

export function UsageView({ root }: { root: string }) {
  const [res, setRes] = useState<UsageReport | null>(null);
  const [tab, setTab] = useState<Tab>("sessions");
  const [period, setPeriod] = useState<Period>("30d");
  const lang = useLang();
  const load = () => void window.mate.usageReport(root).then(setRes);
  useEffect(load, [root]);

  const sessions = useMemo<UsageSession[]>(() => (res?.ok ? res.sessions.filter((s) => inPeriod(s, period)) : []), [res, period]);
  const totals = useMemo(() => sessions.reduce((acc, s) => add(acc, sessionTotal(s)), zero()), [sessions]);
  const agentTotals = useMemo(() => sessions.reduce((acc, s) => add(acc, agentsTotal(s)), zero()), [sessions]);
  const warns = useMemo(() => warnings(sessions), [sessions, lang]);
  const title = (id: string) => sessions.find((s) => s.id === id)?.title ?? id.slice(0, 8);

  if (!res) return <div className="health-page muted">{t("Leyendo transcripts…")}</div>;
  if (!res.ok) return <div className="health-page"><p className="notice">{res.error}</p></div>;

  return (
    <div className="health-page">
      <div className="usage-head">
        <h2>{t("Gasto de tokens")}</h2>
        <div className="tabs">
          {PERIODS.map((p) => <button key={p.id} className={period === p.id ? "active" : ""} onClick={() => setPeriod(p.id)}>{t(p.label)}</button>)}
          <button onClick={load} title={t("Volver a leer los transcripts")}>{t("Actualizar")}</button>
        </div>
      </div>

      <div className="usage-cards">
        <div className="card pad"><div className="muted small">{t("Total procesado")}</div><div className="usage-big">{fmt(grand(totals))}</div><div className="muted small">{t("{sessions} sesiones · {responses} respuestas", { sessions: sessions.length, responses: totals.messages })}</div></div>
        <div className="card pad"><div className="muted small">{t("Salida (generado)")}</div><div className="usage-big">{fmt(totals.output)}</div><div className="muted small">{t("{n} de razonamiento incluidos", { n: fmt(totals.thinking) })}</div></div>
        <div className="card pad"><div className="muted small">{t("Hit de cache")}</div><div className="usage-big">{pct(cacheHit(totals))}</div><div className="muted small">{t("{read} leídos · {written} escritos", { read: fmt(totals.cacheRead), written: fmt(totals.cacheWrite) })}</div></div>
        <div className="card pad"><div className="muted small">{t("Subagentes")}</div><div className="usage-big">{pct(grand(totals) === 0 ? null : grand(agentTotals) / grand(totals))}</div><div className="muted small">{t("{n} del total", { n: fmt(grand(agentTotals)) })}</div></div>
        <div className="card pad"><div className="muted small">{t("Promedio por sesión")}</div><div className="usage-big">{fmt(sessions.length ? grand(totals) / sessions.length : 0)}</div><div className="muted small">{t("{n} de salida", { n: fmt(sessions.length ? totals.output / sessions.length : 0) })}</div></div>
      </div>

      {warns.length > 0 && (
        <div className="card pad usage-warn">
          <b>{t("Para revisar ({n})", { n: warns.length })}</b>
          <ul className="plain">{warns.slice(0, 8).map((w, i) => <li key={i}><span className="mono">{title(w.sessionId)}</span> — {w.text}</li>)}</ul>
        </div>
      )}

      <div className="tabs">
        {TABS.map((x) => <button key={x.id} className={tab === x.id ? "active" : ""} onClick={() => setTab(x.id)}>{t(x.label)}</button>)}
      </div>

      <table>
        <thead>{HEAD(tab === "sessions" ? t("Sesión") : tab === "agents" ? t("Tipo de agente") : tab === "models" ? t("Modelo") : tab === "days" ? t("Día (UTC)") : t("Rama"))}</thead>
        <tbody>
          {tab === "sessions" && sessions.slice().sort((a, b) => grand(sessionTotal(b)) - grand(sessionTotal(a))).slice(0, 100).map((s) => (
            <tr key={s.id}>
              <td title={s.id}>{s.title}<div className="muted small">{s.endedAt.slice(0, 10)} · {s.branches.join(", ") || t("sin rama")}{s.agents.length ? ` · ${t("{n} agentes", { n: s.agents.length })}` : ""}{s.compactions ? ` · ${t("{n} compact.", { n: s.compactions })}` : ""}</div></td>
              <Cells t={sessionTotal(s)} />
            </tr>
          ))}
          {tab === "agents" && groupSum(sessions.flatMap((s) => s.agents), (a) => [a.type], (a) => a.tokens).map((g) => (
            <tr key={g.key}><td>{g.key}<div className="muted small">{t("{n} invocaciones · {avg} por invocación", { n: g.n, avg: fmt(grand(g.tokens) / Math.max(1, g.n)) })}</div></td><Cells t={g.tokens} /></tr>
          ))}
          {tab === "models" && modelRows(sessions)}
          {tab === "days" && dayRows(sessions)}
          {tab === "branches" && groupSum(sessions, (s) => (s.branches.length ? s.branches : ["sin rama"]), sessionTotal).map((g) => (
            <tr key={g.key}><td>{g.key === "sin rama" ? t("sin rama") : g.key}<div className="muted small">{t("{n} sesiones", { n: g.n })}</div></td><Cells t={g.tokens} /></tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        {t("Se cuenta una vez por respuesta de la API (el transcript repite el uso en cada bloque). “Total” suma entrada, salida y cache; el razonamiento ya está dentro de la salida.")}{" "}
        {t("Modelos y Días cuentan solo la conversación principal (los subagentes están en Agentes). Por ramas, una sesión que pasó por varias cuenta entera en cada una. La atribución a spec, ciclo o tarea no se calcula todavía.")}
      </p>
    </div>
  );
}

function sumKeyed(sessions: UsageSession[], pick: (s: UsageSession) => Record<string, TokenBuckets>): { key: string; tokens: TokenBuckets }[] {
  const m = new Map<string, TokenBuckets>();
  for (const s of sessions) for (const [k, v] of Object.entries(pick(s))) m.set(k, add(m.get(k) ?? zero(), v));
  return [...m.entries()].map(([key, tokens]) => ({ key, tokens }));
}

// Per-model and per-day figures come from the conversation itself; the subagents' own model split is in the Agentes tab.
function modelRows(sessions: UsageSession[]) {
  return sumKeyed(sessions, (s) => s.byModel).sort((a, b) => grand(b.tokens) - grand(a.tokens)).map((g) => <tr key={g.key}><td className="mono">{g.key}</td><Cells t={g.tokens} /></tr>);
}

function dayRows(sessions: UsageSession[]) {
  return sumKeyed(sessions, (s) => s.byDay).sort((a, b) => b.key.localeCompare(a.key)).map((g) => <tr key={g.key}><td className="mono">{g.key}</td><Cells t={g.tokens} /></tr>);
}
