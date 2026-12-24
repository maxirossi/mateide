import { useEffect, useRef, useState } from "react";
import { Bell, BellOff, Icon } from "./icons";
import { useNow } from "./clock";
import { agoText } from "./LiveTasks";
import { Dialog } from "./Dialog";
import { AppSelect } from "./AppSelect";
import { currentStatus } from "../notify/navigate";
import { effectiveMode, MUTE_OPTIONS, remainingText, resolvePrefs } from "../notify/prefs";
import { KINDS, type NotificationKind } from "../notify/types";
import type { NotifyApi } from "./useNotifications";
import { isWritable, prefsFor, setGlobal, setKind, setMode, setOverride, usePrefs } from "./notifyStore";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// The notification centre (a bell in the status bar, always visible) and the preferences. Reading, marking as read and clearing only touch
// the list of notifications: they never resolve a question, change a task or run anything. The unread count is independent of the
// count of pending decisions shown in Mission Control.

const KIND_LABEL: Record<NotificationKind, string> = {
  decision: "Decisión pendiente", "decision-reminder": "Recordatorio de decisión pospuesta", "possible-question": "Posible pregunta (inferida)", error: "Error de ejecución", "run-finished": "Ejecución finalizada",
  "context-high": "Contexto largo en una sesión",
  "info-session": "Sesión iniciada", "info-agent": "Agente iniciado", "info-resolved": "Pregunta resuelta",
};
const KIND_HELP: Record<NotificationKind, string> = {
  decision: "Pregunta estructurada confirmada del transcript. Alta prioridad.", "decision-reminder": "Una decisión que pospusiste en el Decision Center vuelve a requerir tu atención (si la pregunta sigue pendiente).", "possible-question": "Texto libre que parece una pregunta; puede ser falsa.",
  error: "Un agente terminó con error (no cuenta un comando fallido que el agente corrige).", "run-finished": "El turno principal terminó, verificado en el transcript.",
  "context-high": "El contexto de una sesión pasó de 200k tokens (y de nuevo a los 500k): conviene compactar o seguir en una sesión nueva.", "info-session": "Informativo.", "info-agent": "Informativo.", "info-resolved": "Informativo.",
};
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;

export function NotificationBell({ api, onPrefs }: { api: NotifyApi; onPrefs: () => void }) {
  useLang();
  const stored = usePrefs();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const g = stored.global;
  const mode = effectiveMode(g, now);
  const left = mode === "dnd" && g.mutedUntil !== null ? remainingText(g.mutedUntil, now) : null;
  const eng = api.engine;
  const unread = api.unread;
  const setModeNow = (m: "normal" | "focus" | "dnd", ms: number | null = null) => { setMode(m, ms === null ? null : Date.now() + ms); eng.syncMute(); };

  return (
    <div className="nb" ref={box}>
      <button className="sb-item nb-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={unread ? t("Notificaciones, {n} sin leer", { n: unread }) : t("Notificaciones")} title={`${unread ? t("Notificaciones · {n} sin leer", { n: unread }) : t("Notificaciones")}${mode === "dnd" ? ` · ${t("No molestar")}` : mode === "focus" ? ` · ${t("Concentración")}` : ""}`}>
        <Icon icon={mode === "dnd" ? BellOff : Bell} size={14} />
        {unread > 0 && <span className="nb-count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="nb-pop" role="dialog" aria-label={t("Centro de notificaciones")}>
          <div className="nb-head">
            <strong>{t("Notificaciones")}</strong>
            <span className="muted small">{t("{n} sin leer", { n: unread })}</span>
            <span className="mc-grow" />
            <button className="mc-btn" onClick={() => eng.markAllRead()} disabled={unread === 0}>{t("Marcar todas leídas")}</button>
            <button className="mc-btn" onClick={() => eng.clear()} disabled={api.items.length === 0} title={t("Quita las notificaciones de la lista. No cambia ninguna decisión ni tarea.")}>{t("Limpiar")}</button>
          </div>
          <div className="nb-modes" role="group" aria-label={t("Modo")}>
            <button className={`mc-btn${mode === "normal" ? " on" : ""}`} aria-pressed={mode === "normal"} onClick={() => setModeNow("normal")}>{t("Normal")}</button>
            <button className={`mc-btn${mode === "focus" ? " on" : ""}`} aria-pressed={mode === "focus"} onClick={() => setModeNow("focus")} title={t("Solo decisiones confirmadas y errores. No activa lo que deshabilitaste.")}>{t("Concentración")}</button>
            <button className={`mc-btn${mode === "dnd" ? " on" : ""}`} aria-pressed={mode === "dnd"} onClick={() => setModeNow("dnd")} title={t("Sin avisos emergentes; el centro y los contadores siguen.")}>{t("No molestar")}</button>
            <AppSelect size="compact" value="" onChange={(v) => v && setModeNow("dnd", Number(v))} aria-label={t("Silenciar por un tiempo")}>
              <option value="">{t("Silenciar…")}</option>
              {MUTE_OPTIONS.map((o) => <option key={o.ms} value={o.ms}>{t(o.label)}</option>)}
            </AppSelect>
          </div>
          {mode === "dnd" && <p className="nb-dnd small">{left ? t("No molestar · quedan {time}", { time: left }) : t("No molestar hasta que lo desactives")}</p>}
          {api.items.length === 0 ? <p className="muted nb-none">{t("Sin novedades.")}</p> : (
            <ul className="plain nb-list">
              {api.items.map((it) => {
                const e = it.event;
                const status = currentStatus(e, api.ctx);
                return (
                  <li key={e.id} className={it.read ? "read" : "unread"}>
                    <div className="nb-main">
                      <strong>{t(KIND_LABEL[e.kind])}</strong>
                      <span className="muted small"> · {base(e.repo)}{e.agentLabel ? ` · ${e.agentLabel}` : ""} · {agoText(it.at, now)}</span>
                      <div className="small">{t("Estado actual:")} <em>{status}</em></div>
                    </div>
                    <div className="nb-acts">
                      <button className="mc-btn" onClick={() => { setOpen(false); api.open(e); }} title={t("Lleva al origen. No ejecuta nada.")}>{t("Ir")}</button>
                      {!it.read && <button className="mc-btn" onClick={() => eng.markRead(e.id)} title={t("Solo marca la notificación como leída.")}>{t("Leída")}</button>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="nb-foot"><button className="mc-btn" onClick={() => { setOpen(false); onPrefs(); }}>{t("Preferencias…")}</button></div>
        </div>
      )}
    </div>
  );
}

const Check = ({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) => (
  <label className="np-row" title={hint}><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> <span>{label}</span>{hint && <span className="muted small"> {hint}</span>}</label>
);

export function NotifyPrefsDialog({ root, api, onClose }: { root: string | null; api: NotifyApi; onClose: () => void }) {
  useLang();
  const stored = usePrefs();
  const g = stored.global;
  const ov = root ? stored.perRepo[root] : undefined;
  const eff = resolvePrefs(stored, root);
  const [testMsg, setTestMsg] = useState("");
  const eng = api.engine;
  const tri = (k: NotificationKind) => (ov?.kinds?.[k] === undefined ? "global" : ov.kinds[k] ? "on" : "off");
  const setTri = (k: NotificationKind, v: string) => {
    if (!root) return;
    const kinds = { ...(ov?.kinds ?? {}) };
    if (v === "global") delete kinds[k]; else kinds[k] = v === "on";
    setOverride(root, { enabled: ov?.enabled, kinds: Object.keys(kinds).length ? kinds : undefined });
  };
  void prefsFor;
  return (
    <Dialog title={t("Preferencias de notificaciones")} onClose={onClose}>
      {!isWritable() && <p className="notice">{t("⚠ Estas preferencias las guardó una versión más nueva de la app: se usan pero no se modifican.")}</p>}
      <section className="np-sec">
        <Check label={t("Notificaciones habilitadas")} checked={g.enabled} onChange={(v) => setGlobal({ enabled: v })} />
        <Check label={t("Notificaciones de escritorio (con la ventana en segundo plano)")} checked={g.desktop} disabled={!g.enabled} onChange={(v) => { setGlobal({ desktop: v }); if (v) eng.retryNative(); }} />
        <Check label={t("Avisos dentro de la app (con la ventana en foco)")} checked={g.toasts} disabled={!g.enabled} onChange={(v) => setGlobal({ toasts: v })} />
        <Check label={t("Vista previa del contenido")} hint={t("Agrega un fragmento corto de la pregunta (nunca de errores). Apagado por defecto.")} checked={g.preview} disabled={!g.enabled} onChange={(v) => setGlobal({ preview: v })} />
        <Check label={t("Agrupar avisos de baja prioridad")} checked={g.grouping} disabled={!g.enabled} onChange={(v) => setGlobal({ grouping: v })} />
        <label className="np-row">{t("Ventana de agrupación")} <AppSelect size="compact" value={String(g.groupWindowSec)} onChange={(v) => setGlobal({ groupWindowSec: Number(v) })} aria-label={t("Ventana de agrupación")}>{[5, 10, 20, 30, 60].map((s) => <option key={s} value={s}>{s} s</option>)}</AppSelect></label>
      </section>
      <section className="np-sec">
        <h3>{t("Qué avisar")}</h3>
        <table className="np-kinds"><thead><tr><th>{t("Evento")}</th><th>Global</th>{root && <th title={base(root)}>{t("Este proyecto")}</th>}</tr></thead>
          <tbody>{KINDS.map((k) => (
            <tr key={k}><td title={t(KIND_HELP[k])}>{t(KIND_LABEL[k])}</td>
              <td><input type="checkbox" checked={g.kinds[k]} disabled={!g.enabled} onChange={(e) => setKind(k, e.target.checked)} aria-label={t("{kind} (global)", { kind: t(KIND_LABEL[k]) })} /></td>
              {root && <td><AppSelect size="compact" value={tri(k)} onChange={(v) => setTri(k, v)} aria-label={t("{kind} (este proyecto)", { kind: t(KIND_LABEL[k]) })}><option value="global">{t("Como el global")}</option><option value="on">{t("Sí")}</option><option value="off">No</option></AppSelect></td>}
            </tr>))}</tbody></table>
        {root && <Check label={t("Notificar en este proyecto ({project})", { project: base(root) })} checked={ov?.enabled ?? true} onChange={(v) => setOverride(root, { enabled: v ? undefined : false, kinds: ov?.kinds })} />}
        <p className="muted small">{t("Lo que desactivás acá no lo reactiva ningún modo. Concentración solo deja pasar decisiones confirmadas y errores. Valores en vigor en este proyecto: {active} de {total} eventos.", { active: KINDS.filter((k) => eff.kinds[k] && eff.enabled).length, total: KINDS.length })}</p>
      </section>
      <section className="np-sec">
        <h3>{t("Probar")}</h3>
        <div className="obs-actions">
          <button onClick={() => void eng.test("toast").then(() => setTestMsg(t("Se mostró el aviso interno de prueba.")))}>{t("Probar aviso interno")}</button>
          <button onClick={() => void eng.test("native").then((r) => setTestMsg(r === "native" ? t("Se envió la notificación del sistema de prueba.") : r === "unsupported" ? t("Este sistema no soporta notificaciones de escritorio: quedan el centro y los contadores.") : t("El sistema no pudo mostrar la notificación.")))}>{t("Probar notificación del sistema")}</button>
        </div>
        {testMsg && <p className="small" role="status">{testMsg}</p>}
        <p className="muted small">{t("El contenido de la prueba es sintético: no corresponde a ningún trabajo real.")}</p>
      </section>
      <div className="obs-actions"><button className="primary" onClick={onClose}>{t("Cerrar")}</button></div>
    </Dialog>
  );
}
