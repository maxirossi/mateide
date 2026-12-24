import { useEffect, useMemo, useState } from "react";
import type { PromptEntry, PromptHistory, PromptSource } from "../shared";
import { fmtDuration, fmtTokens, filterPrompts, groupByDay, NO_FILTER, SOURCE_LABEL, type PromptFilter } from "./promptModel";
import { pushToast } from "./Toasts";
import { AppSearchInput } from "./AppField";
import { AppSelect } from "./AppSelect";
import { Markdown } from "./Markdown";
import { locale, t } from "../i18n/index.ts";

// The last 500 prompts typed into Claude Code in this repo (and its worktrees), with where, when and what each one led to.
// Read from the local transcripts; nothing is stored or sent. Prompts can hold pasted text: this screen only shows it on this machine.

const dayLabel = (day: string): string => {
  const d = new Date(`${day}T12:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  const s = d.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const hour = (iso: string) => new Date(iso).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function Row({ p, open, onToggle, onFlow, onPaste }: { p: PromptEntry; open: boolean; onToggle: () => void; onFlow: (id: string) => void; onPaste: (text: string) => boolean }) {
  const turn = p.turn;
  const total = turn.tokens.input + turn.tokens.output + turn.tokens.cacheRead + turn.tokens.cacheWrite;
  return (
    <li className={`prompt-row${open ? " open" : ""}`}>
      <button className="prompt-main" onClick={onToggle} aria-expanded={open}>
        <span className="prompt-time mono small">{hour(p.time)}</span>
        <span className="prompt-text">{p.text}</span>
      </button>
      <div className="prompt-meta small muted">
        <span title={p.sessionId}>{p.sessionTitle}</span>
        <span>#{p.index}</span>
        {p.branch && <span className="chip">{p.branch}</span>}
        {p.worktree && <span className="chip" title={p.cwd ?? ""}>worktree {p.worktree}</span>}
        {p.source !== "typed" && <span className="chip">{t(SOURCE_LABEL[p.source])}</span>}
        {p.images > 0 && <span>🖼 {p.images}</span>}
        {p.pastes > 0 && <span>📋 {p.pastes > 1 ? t("{n} pegados", { n: p.pastes }) : t("{n} pegado", { n: p.pastes })}</span>}
      </div>
      {open && (
        <div className="prompt-detail">
          {p.length > p.text.length && <p className="muted small">{t("… {n} caracteres más no se muestran.", { n: p.length - p.text.length })}</p>}
          <dl className="obs-dl small">
            <dt>{t("Fecha y hora")}</dt><dd>{new Date(p.time).toLocaleString(locale())}</dd>
            <dt>{t("Sesión")}</dt><dd><span className="mono">{p.sessionId}</span></dd>
            <dt>{t("Carpeta")}</dt><dd className="mono">{p.cwd ?? "—"}</dd>
            <dt>{t("Modo / origen")}</dt><dd>{[p.permissionMode, p.entrypoint, p.version && `Claude Code ${p.version}`].filter(Boolean).join(" · ") || "—"}</dd>
            <dt>{t("Turno")}</dt>
            <dd>
              {turn.model ?? "—"}{turn.effort ? ` · ${t("esfuerzo {effort}", { effort: turn.effort })}` : ""} · {fmtDuration(turn.durationMs)} · {t("{n} herramientas", { n: turn.toolCalls })}{turn.filesEdited ? ` · ${t("{n} archivos editados", { n: turn.filesEdited })}` : ""}{turn.errors ? ` · ${t("{n} con error", { n: turn.errors })}` : ""}{turn.interrupted ? ` · ${t("interrumpida")}` : ""}
              {turn.agents.length > 0 && <div className="muted">{t("Subagentes:")} {turn.agents.join(", ")}</div>}
            </dd>
            <dt>{t("Tokens del turno")}</dt><dd>{fmtTokens(total)} {t("(salida {output} · cache {cache})", { output: fmtTokens(turn.tokens.output), cache: fmtTokens(turn.tokens.cacheRead) })} <span className="muted">{t("sin contar subagentes")}</span></dd>
          </dl>
          <div className="prompt-answer">
            <div className="prompt-answer-head small muted">{t("Respuesta")}{turn.model ? ` · ${turn.model}` : ""}</div>
            {p.response ? <Markdown source={p.response} /> : <p className="muted small">{t("Sin respuesta en texto (solo usó herramientas o el turno quedó en curso).")}</p>}
            {p.responseLength > p.response.length && <p className="muted small">{t("… {n} caracteres más no se muestran.", { n: p.responseLength - p.response.length })}</p>}
          </div>
          <div className="obs-actions">
            <button onClick={() => void navigator.clipboard.writeText(p.text).then(() => pushToast({ title: t("Prompt copiado"), body: "", tone: "info" }))}>{t("Copiar")}</button>
            <button title={t("Lo pega en la terminal activa, sin enviarlo")} onClick={() => !onPaste(p.text) && pushToast({ title: t("No hay una terminal abierta"), body: t("Abrí una terminal y volvé a probar."), tone: "warn" })}>{t("Pegar en terminal")}</button>
            <button onClick={() => onFlow(p.sessionId)}>{t("Ver flujo")}</button>
          </div>
        </div>
      )}
    </li>
  );
}

export function PromptsView({ root, onOpenFlow, onPaste }: { root: string; onOpenFlow: (sessionId: string) => void; onPaste: (text: string) => boolean }) {
  const [res, setRes] = useState<PromptHistory | null>(null);
  const [f, setF] = useState<PromptFilter>(NO_FILTER);
  const [openId, setOpenId] = useState<string | null>(null);
  const load = () => void window.mate.promptHistory(root).then(setRes);
  useEffect(load, [root]);

  const all = res?.ok ? res.prompts : [];
  const sessions = useMemo(() => [...new Map(all.map((p) => [p.sessionId, p.sessionTitle])).entries()], [all]);
  const branches = useMemo(() => [...new Set(all.flatMap((p) => (p.branch ? [p.branch] : [])))].sort(), [all]);
  const shown = useMemo(() => filterPrompts(all, f), [all, f]);
  const groups = useMemo(() => groupByDay(shown), [shown]);
  const set = (patch: Partial<PromptFilter>) => setF((c) => ({ ...c, ...patch }));

  if (!res) return <div className="health-page muted">{t("Leyendo transcripts…")}</div>;
  if (!res.ok) return <div className="health-page"><p className="notice">{res.error}</p></div>;

  return (
    <div className="health-page">
      <div className="usage-head">
        <h2>{t("Historial de prompts")}</h2>
        <button onClick={load} title={t("Volver a leer los transcripts")}>{t("Actualizar")}</button>
      </div>
      <div className="prompt-filters">
        <AppSearchInput className="prompt-search" placeholder={t("Buscar en el texto, la sesión, la rama…")} value={f.q} onChange={(q) => set({ q })} />
        <AppSelect size="compact" searchable searchPlaceholder={t("Buscar sesión…")} value={f.session} onChange={(session) => set({ session })} aria-label={t("Sesión")} className="prompt-select">
          <option value="all">{t("Todas las sesiones")}</option>
          {sessions.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </AppSelect>
        <AppSelect size="compact" searchable searchPlaceholder={t("Buscar rama…")} value={f.branch} onChange={(branch) => set({ branch })} aria-label={t("Rama")}>
          <option value="all">{t("Todas las ramas")}</option>
          {branches.map((b) => <option key={b} value={b}>{b}</option>)}
        </AppSelect>
        <AppSelect size="compact" value={f.source} onChange={(source) => set({ source: source as PromptSource | "all" })} aria-label={t("Origen")}>
          <option value="all">{t("Todo origen")}</option>
          {(Object.keys(SOURCE_LABEL) as PromptSource[]).map((s) => <option key={s} value={s}>{t(SOURCE_LABEL[s])}</option>)}
        </AppSelect>
      </div>
      <p className="muted small">{t("{shown} de {total} prompts (los últimos 500) · {scanned} de {sessions} sesiones leídas", { shown: shown.length, total: all.length, scanned: res.scannedSessions, sessions: res.totalSessions })}</p>
      {groups.length === 0 && <p className="muted">{t("Ningún prompt coincide con el filtro.")}</p>}
      {groups.map((g) => (
        <section key={g.day}>
          <h3 className="prompt-day">{dayLabel(g.day)} <span className="muted small">({g.items.length})</span></h3>
          <ul className="plain prompt-list">
            {g.items.map((p) => <Row key={p.id} p={p} open={openId === p.id} onToggle={() => setOpenId(openId === p.id ? null : p.id)} onFlow={onOpenFlow} onPaste={onPaste} />)}
          </ul>
        </section>
      ))}
    </div>
  );
}
