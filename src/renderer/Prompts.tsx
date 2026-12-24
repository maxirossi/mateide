import { useEffect, useMemo, useState } from "react";
import type { PromptEntry, PromptHistory, PromptSource } from "../shared";
import { fmtDuration, fmtTokens, filterPrompts, groupByDay, NO_FILTER, SOURCE_LABEL, type PromptFilter } from "./promptModel";
import { pushToast } from "./Toasts";
import { AppSearchInput } from "./AppField";
import { AppSelect } from "./AppSelect";
import { Markdown } from "./Markdown";

// The last 500 prompts typed into Claude Code in this repo (and its worktrees), with where, when and what each one led to.
// Read from the local transcripts; nothing is stored or sent. Prompts can hold pasted text: this screen only shows it on this machine.

const dayLabel = (day: string): string => {
  const d = new Date(`${day}T12:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  const s = d.toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const hour = (iso: string) => new Date(iso).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function Row({ p, open, onToggle, onFlow, onPaste }: { p: PromptEntry; open: boolean; onToggle: () => void; onFlow: (id: string) => void; onPaste: (text: string) => boolean }) {
  const t = p.turn;
  const total = t.tokens.input + t.tokens.output + t.tokens.cacheRead + t.tokens.cacheWrite;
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
        {p.source !== "typed" && <span className="chip">{SOURCE_LABEL[p.source]}</span>}
        {p.images > 0 && <span>🖼 {p.images}</span>}
        {p.pastes > 0 && <span>📋 {p.pastes} pegado{p.pastes > 1 ? "s" : ""}</span>}
      </div>
      {open && (
        <div className="prompt-detail">
          {p.length > p.text.length && <p className="muted small">… {p.length - p.text.length} caracteres más no se muestran.</p>}
          <dl className="obs-dl small">
            <dt>Fecha y hora</dt><dd>{new Date(p.time).toLocaleString("es-AR")}</dd>
            <dt>Sesión</dt><dd><span className="mono">{p.sessionId}</span></dd>
            <dt>Carpeta</dt><dd className="mono">{p.cwd ?? "—"}</dd>
            <dt>Modo / origen</dt><dd>{[p.permissionMode, p.entrypoint, p.version && `Claude Code ${p.version}`].filter(Boolean).join(" · ") || "—"}</dd>
            <dt>Turno</dt>
            <dd>
              {t.model ?? "—"}{t.effort ? ` · esfuerzo ${t.effort}` : ""} · {fmtDuration(t.durationMs)} · {t.toolCalls} herramientas{t.filesEdited ? ` · ${t.filesEdited} archivos editados` : ""}{t.errors ? ` · ${t.errors} con error` : ""}{t.interrupted ? " · interrumpida" : ""}
              {t.agents.length > 0 && <div className="muted">Subagentes: {t.agents.join(", ")}</div>}
            </dd>
            <dt>Tokens del turno</dt><dd>{fmtTokens(total)} (salida {fmtTokens(t.tokens.output)} · cache {fmtTokens(t.tokens.cacheRead)}) <span className="muted">sin contar subagentes</span></dd>
          </dl>
          <div className="prompt-answer">
            <div className="prompt-answer-head small muted">Respuesta{t.model ? ` · ${t.model}` : ""}</div>
            {p.response ? <Markdown source={p.response} /> : <p className="muted small">Sin respuesta en texto (solo usó herramientas o el turno quedó en curso).</p>}
            {p.responseLength > p.response.length && <p className="muted small">… {p.responseLength - p.response.length} caracteres más no se muestran.</p>}
          </div>
          <div className="obs-actions">
            <button onClick={() => void navigator.clipboard.writeText(p.text).then(() => pushToast({ title: "Prompt copiado", body: "", tone: "info" }))}>Copiar</button>
            <button title="Lo pega en la terminal activa, sin enviarlo" onClick={() => !onPaste(p.text) && pushToast({ title: "No hay una terminal abierta", body: "Abrí una terminal y volvé a probar.", tone: "warn" })}>Pegar en terminal</button>
            <button onClick={() => onFlow(p.sessionId)}>Ver flujo</button>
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

  if (!res) return <div className="health-page muted">Leyendo transcripts…</div>;
  if (!res.ok) return <div className="health-page"><p className="notice">{res.error}</p></div>;

  return (
    <div className="health-page">
      <div className="usage-head">
        <h2>Historial de prompts</h2>
        <button onClick={load} title="Volver a leer los transcripts">Actualizar</button>
      </div>
      <div className="prompt-filters">
        <AppSearchInput className="prompt-search" placeholder="Buscar en el texto, la sesión, la rama…" value={f.q} onChange={(q) => set({ q })} />
        <AppSelect size="compact" searchable searchPlaceholder="Buscar sesión…" value={f.session} onChange={(session) => set({ session })} aria-label="Sesión" className="prompt-select">
          <option value="all">Todas las sesiones</option>
          {sessions.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </AppSelect>
        <AppSelect size="compact" searchable searchPlaceholder="Buscar rama…" value={f.branch} onChange={(branch) => set({ branch })} aria-label="Rama">
          <option value="all">Todas las ramas</option>
          {branches.map((b) => <option key={b} value={b}>{b}</option>)}
        </AppSelect>
        <AppSelect size="compact" value={f.source} onChange={(source) => set({ source: source as PromptSource | "all" })} aria-label="Origen">
          <option value="all">Todo origen</option>
          {(Object.keys(SOURCE_LABEL) as PromptSource[]).map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
        </AppSelect>
      </div>
      <p className="muted small">{shown.length} de {all.length} prompts (los últimos 500) · {res.scannedSessions} de {res.totalSessions} sesiones leídas</p>
      {groups.length === 0 && <p className="muted">Ningún prompt coincide con el filtro.</p>}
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
