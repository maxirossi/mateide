import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { agentText, copyOf, type Decision } from "../decisions/model";
import { newManualId } from "../decisions/identity";
import { looksSensitive } from "../decisions/redact";
import { LIMITS, PRIORITIES, PRIORITY_LABEL, WORK_LABEL, type DecisionOption, type ManualContent, type Op, type OpResult, type Patch, type Priority } from "../decisions/types";
import type { NavTarget } from "../notify/types";
import { AppInput, AppTextarea } from "./AppField";
import { AppSelect } from "./AppSelect";
import { ContinueContext, type ContinueApi } from "./Continue";
import { Dialog, Field } from "./Dialog";
import { mutate } from "./decisionStore";
import { useNow } from "./clock";
import { STATUS_LABEL, waitText, CONFIDENCE_LABEL } from "./attentionView";
import { HistoricalTerminalControl, TerminalControl } from "./TerminalControl";
import { terminalAction, wsText } from "./missionModel";
import { pushToast } from "./Toasts";
import { getLang, t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// The detail side of the Decision Center, and everything the person does to a decision: investigating, priority, postponing, a draft
// of the reply, archiving, manual decisions. None of it touches the observed side: the question stays pending in Claude until it is
// answered in the terminal, whatever is organised here. Texts of agents and files are rendered as plain text (React escapes them).

const LETTERS = "ABCDEFGH";
const when = (ms: number) => new Date(ms).toLocaleString(getLang() === "en" ? "en-US" : [], { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const clockOf = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Runs one operation on a decision; the first time an observed decision is managed it carries the minimal copy to keep. */
export function useActions(root: string) {
  const run = useCallback(async (d: Decision, patch: Patch): Promise<OpResult> => {
    let seed;
    if (!d.personal && d.origin === "observed") {
      const a = d.session?.attention.find((x) => x.id === d.attentionId);
      if (!a || !d.session) { const r: OpResult = { ok: false, code: "missing", message: t("La sesión ya no se observa: no se puede empezar a gestionar esta decisión.") }; pushToast({ title: t("No se pudo"), body: r.message, tone: "warn" }); return r; }
      seed = copyOf(a, d.session);
    }
    const r = await mutate(root, { type: "patch", id: d.id, patch, seed } as Op);
    if (!r.ok && r.code !== "conflict") pushToast({ title: t("No se pudo guardar"), body: r.message, tone: "warn" });
    return r;
  }, [root]);
  return run;
}

// ---------------- postpone ----------------

const SNOOZES = [{ label: "5 minutos", ms: 5 * 60_000 }, { label: "15 minutos", ms: 15 * 60_000 }, { label: "30 minutos", ms: 30 * 60_000 }, { label: "1 hora", ms: 3_600_000 }, { label: "2 horas", ms: 7_200_000 }];
const tomorrow9 = (now: number): number => { const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.getTime(); };
const toLocalInput = (ms: number): string => { const d = new Date(ms); const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };

function SnoozeMenu({ d, act }: { d: Decision; act: (p: Patch) => void }) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(() => toLocalInput(Date.now() + 3_600_000));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", down); window.addEventListener("keydown", key);
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key); };
  }, [open]);
  const pick = (until: number | null) => { setOpen(false); act({ type: "snooze", until }); };
  const customMs = new Date(custom).getTime();
  return (
    <div className="dc-menu" ref={ref}>
      <button className="mc-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} title={t("Silencia el recordatorio personal. No cambia lo que Claude está esperando.")}>{t("Posponer ▾")}</button>
      {open && (
        <div className="dc-pop" role="menu">
          {SNOOZES.map((s) => <button key={s.label} role="menuitem" className="dc-pop-item" onClick={() => pick(Date.now() + s.ms)}>{t(s.label)}</button>)}
          <button role="menuitem" className="dc-pop-item" onClick={() => pick(tomorrow9(Date.now()))}>{t("Mañana (09:00)")}</button>
          <button role="menuitem" className="dc-pop-item" onClick={() => pick(null)}>{t("Sin fecha")}</button>
          <div className="dc-pop-custom">
            <label className="muted small">{t("Fecha y hora (tu zona horaria)")}</label>
            <input type="datetime-local" className="app-field" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label={t("Fecha y hora personalizadas")} />
            <button className="mc-btn" disabled={!Number.isFinite(customMs) || customMs <= Date.now()} onClick={() => pick(customMs)}>{t("Posponer hasta esa hora")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- draft ----------------

type Save = "clean" | "dirty" | "saving" | "saved" | "error" | "conflict";
const AUTOSAVE_MS = 700;

const CHOICES = ["Elijo: ", "I choose: "];
/** Puts (or removes) the "Elijo: …" first line of a draft, leaving the rest of the text alone. */
function withChoice(text: string, line: string | null): string {
  // The draft is persisted: recognise the line in either language, so switching does not leave a stale one behind.
  const rest = CHOICES.some((c) => text.startsWith(c)) ? text.replace(/^[^\n]*\n*/, "") : text;
  const choice = t("Elijo: ");
  return line ? (rest ? `${choice}${line}\n\n${rest}` : `${choice}${line}`) : rest;
}

const BLANK_LINE = "\n\n";
const SEND_PREF = "mateide.decisions.sendToClaude";
const readSendPref = (): boolean => { try { return localStorage.getItem(SEND_PREF) !== "0"; } catch { return true; } };

function DraftEditor({ d, act, closedNote, choice, api }: { d: Decision; act: (p: Patch) => Promise<OpResult>; closedNote: string | null; choice: string | null; api: ContinueApi | null }) {
  const lang = useLang();
  const stored = d.personal?.draft?.text ?? "";
  const storedRev = d.personal?.draftRev ?? 0;
  const [text, setText] = useState(stored);
  const [save, setSave] = useState<Save>("clean");
  const [err, setErr] = useState("");
  const [theirs, setTheirs] = useState<{ text: string; rev: number } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const base = useRef(storedRev);       // the draft revision this editor last saw: what makes an edit from another window a conflict
  const dirty = useRef(false);
  const latest = useRef(text);
  latest.current = text;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflight = useRef(false);
  const idRef = useRef(d.id);
  const [sendOn, setSendOn] = useState(readSendPref);
  const [sending, setSending] = useState(false);
  const [askResume, setAskResume] = useState(false);
  const toggleSend = (v: boolean) => { setSendOn(v); setAskResume(false); try { localStorage.setItem(SEND_PREF, v ? "1" : "0"); } catch { /* optional */ } };
  // Where the answer would go: an open terminal of that session, or a resume of it. Same policy as the "Retomar sesión" button.
  const target = useMemo(() => (d.session && api ? terminalAction(d.session, api.inTerminal) : null), [d.session, api, lang]);

  // Another window (or the first load) changed the stored draft: adopt it only when this editor has nothing unsaved. Never overwrite typing.
  useEffect(() => {
    if (dirty.current) return;
    setText(stored); base.current = storedRev;
    setSave("clean");
  }, [stored, storedRev]);

  const flush = useCallback(async (force?: { rev: number }) => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (inflight.current && !force) { timer.current = setTimeout(() => void flush(), 200); return; }
    const value = latest.current;
    inflight.current = true; setSave("saving");
    const r = await act({ type: "draft", text: value, baseDraftRev: force ? force.rev : base.current });
    inflight.current = false;
    if (r.ok) {
      base.current = r.record?.draftRev ?? base.current;
      if (latest.current === value) { dirty.current = false; setSave("saved"); setTheirs(null); setErr(""); }
      else { setSave("dirty"); timer.current = setTimeout(() => void flush(), AUTOSAVE_MS); }
    } else if (r.code === "conflict") {
      setSave("conflict"); setTheirs({ text: r.current?.draft?.text ?? "", rev: r.current?.draftRev ?? 0 });
    } else { setSave("error"); setErr(r.message); }
  }, [act]);

  // Ticking alternatives writes them as the first line of the draft; the person keeps editing the rest.
  const firstChoice = useRef(true);
  useEffect(() => {
    if (firstChoice.current) { firstChoice.current = false; return; }
    onChange(withChoice(latest.current, choice));
  }, [choice]); // eslint-disable-line react-hooks/exhaustive-deps


  const onChange = (v: string) => {
    setText(v); latest.current = v; dirty.current = true; setSave("dirty"); setConfirmClear(false);
    if (save === "conflict") return; // the person decides what to do with the conflict first; typing stays local
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS);
  };

  // Leaving this decision (or the screen) saves what is pending instead of losing it.
  useEffect(() => () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } if (dirty.current && idRef.current) void act({ type: "draft", text: latest.current, baseDraftRev: base.current }); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const copy = async () => {
    try { await navigator.clipboard.writeText(text); pushToast({ title: t("Borrador copiado"), body: t("Copiar no responde nada: la pregunta sigue pendiente en Claude hasta que la respondas en la terminal."), tone: "info" }); }
    catch { pushToast({ title: t("No se pudo copiar"), body: t("El portapapeles no está disponible."), tone: "warn" }); }
  };
  const send = async () => {
    if (!api || !d.session || !target || target.kind === "none") return;
    if (target.kind === "resume" && target.warn && !askResume) { setAskResume(true); return; }
    setAskResume(false); setSending(true);
    if (dirty.current) await flush(); // what is sent is what is saved
    const ok = await api.answer(d.session.id, latest.current, target.kind === "resume" ? { command: target.command, cwd: target.cwd, title: `↻ ${d.session.title.slice(0, 30)}` } : undefined);
    setSending(false);
    pushToast(ok ? { title: t("Respuesta enviada a Claude"), body: target.kind === "resume" ? t("Se retomó la sesión y se escribió tu respuesta en su terminal.") : t("Se escribió tu respuesta en la terminal de la sesión."), tone: "info" } : { title: t("No se pudo enviar"), body: t("No apareció la terminal de la sesión. Tu borrador sigue guardado: copialo y pegalo a mano."), tone: "warn" });
  };
  const clear = async () => { setConfirmClear(false); setText(""); latest.current = ""; dirty.current = true; await flush(); };

  const label = save === "saving" ? t("Guardando…") : save === "saved" ? t("Guardado") : save === "dirty" ? t("Cambios sin guardar") : save === "error" ? t("Error al guardar: {error}", { error: err }) : save === "conflict" ? t("Cambios concurrentes") : text ? t("Guardado") : t("Sin borrador");
  return (
    <section className="dc-sec" aria-label={t("Borrador de respuesta")}>
      <div className="dc-sec-head"><h3>{t("Borrador de respuesta")}</h3><span className={`dc-save dc-save-${save}`} role="status">{label}</span></div>
      {closedNote && <p className="mc-warn small">{closedNote}</p>}
      {save === "conflict" && theirs && (
        <div className="dc-conflict" role="alert">
          <p className="small"><strong>{t("El borrador cambió desde otra ventana.")}</strong> {t("Tu texto sigue acá y no se guardó. Elegí cuál conservar:")}</p>
          <pre className="dc-quote">{theirs.text || t("(vacío)")}</pre>
          <div className="dc-row">
            <button className="mc-btn" onClick={() => { setText(theirs.text); latest.current = theirs.text; dirty.current = false; base.current = theirs.rev; setSave("saved"); setTheirs(null); }}>{t("Usar el de la otra ventana")}</button>
            <button className="mc-btn" onClick={() => void flush({ rev: theirs.rev })}>{t("Conservar el mío")}</button>
          </div>
        </div>
      )}
      <AppTextarea className="dc-draft" value={text} onChange={(e) => onChange(e.target.value)} placeholder={t("Escribí acá tu respuesta. Se guarda sola en este equipo y solo se envía a Claude cuando apretás «Enviar a Claude».")} aria-label={t("Borrador de respuesta")} rows={7} spellCheck={false} maxLength={LIMITS.draftChars} />
      {looksSensitive(text) && <p className="mc-warn small">{t("Parece contener un dato sensible (token, clave o dato personal). El borrador se guarda en este equipo, en texto plano.")}</p>}
      {d.session && target && (
        <div className="dc-row">
          <label className="small"><input type="checkbox" checked={sendOn} onChange={(e) => toggleSend(e.target.checked)} /> {t("Enviar a Claude")}</label>
          <span className="muted small">{target.kind === "focus" ? t("La terminal de la sesión está abierta: se escribe ahí.") : target.kind === "resume" ? t("La terminal está cerrada: se retoma la sesión y se envía.") : target.reason}</span>
          {sendOn && target.kind !== "none" && !askResume && <button className="mc-btn" disabled={!text.trim() || sending || save === "conflict"} onClick={() => void send()}>{sending ? t("Enviando…") : t("Enviar a Claude")}</button>}
          {askResume && target.kind === "resume" && <span className="mc-confirm"><span className="mc-warn">{target.warn}</span><button className="mc-btn" onClick={() => void send()}>{t("Retomar y enviar")}</button><button className="mc-btn" onClick={() => setAskResume(false)}>{t("Cancelar")}</button></span>}
        </div>
      )}
      <div className="dc-row">
        <button className="mc-btn" disabled={!text} onClick={() => void copy()}>{t("Copiar")}</button>
        {save === "error" && <button className="mc-btn" onClick={() => void flush()}>{t("Reintentar")}</button>}
        {!confirmClear ? <button className="mc-btn" disabled={!text} onClick={() => setConfirmClear(true)}>{t("Limpiar")}</button>
          : <span className="mc-confirm"><span className="mc-warn">{t("¿Borrar el borrador? No se puede deshacer.")}</span><button className="mc-btn" onClick={() => void clear()}>{t("Borrar")}</button><button className="mc-btn" onClick={() => setConfirmClear(false)}>{t("Cancelar")}</button></span>}
        <span className="muted small">{text.length.toLocaleString()} / {LIMITS.draftChars.toLocaleString()}</span>
      </div>
    </section>
  );
}

// ---------------- manual decision dialog ----------------

export function ManualDialog({ root, initial, sessions, onClose }: { root: string; initial?: Decision; sessions: { key: string; title: string; workspace: string }[]; onClose: () => void }) {
  const m0 = initial?.personal?.manual;
  const [title, setTitle] = useState(m0?.title ?? "");
  const [question, setQuestion] = useState(m0?.question ?? "");
  const [options, setOptions] = useState<DecisionOption[]>(m0?.options ?? []);
  const [priority, setPriority] = useState<Priority>(initial?.priority ?? "normal");
  const [ws, setWs] = useState(m0?.workspace ?? "");
  const [session, setSession] = useState(m0?.sessionKey ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wsOpts = [...new Set(sessions.map((s) => s.workspace))];
  const valid = title.trim() !== "" || question.trim() !== "";
  const submit = async () => {
    setBusy(true); setError("");
    const manual: ManualContent = { title: title.trim(), question, options: options.filter((o) => o.label.trim()), ...(ws ? { workspace: ws } : {}), ...(session ? { sessionKey: session } : {}) };
    let r: OpResult;
    if (initial) {
      r = await mutate(root, { type: "patch", id: initial.id, patch: { type: "manual", content: manual } });
      if (r.ok && priority !== initial.priority) r = await mutate(root, { type: "patch", id: initial.id, patch: { type: "priority", value: priority } });
    } else r = await mutate(root, { type: "create-manual", id: newManualId(crypto.randomUUID()), manual, priority });
    setBusy(false);
    if (r.ok) onClose(); else setError(r.message);
  };
  return (
    <Dialog title={initial ? t("Editar decisión manual") : t("Nueva decisión manual")} onClose={onClose}>
      <p className="muted small">{t("Una decisión que no viene de una pregunta detectada. Se guarda solo en este equipo, aparte de las notas personales, y no se envía a ningún lado.")}</p>
      <Field label={t("Título")}><AppInput value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("Ej.: Estrategia de caché para el servicio de precios")} maxLength={LIMITS.titleChars} aria-label={t("Título")} autoFocus /></Field>
      <Field label={t("Pregunta o problema")}><AppTextarea value={question} onChange={(e) => setQuestion(e.target.value)} rows={5} aria-label={t("Pregunta o problema")} /></Field>
      <Field label={t("Alternativas (opcional)")}>
        <div className="dc-opts">
          {options.map((o, i) => (
            <div key={i} className="dc-opt-edit"><span className="dc-letter">{LETTERS[i]}</span>
              <AppInput value={o.label} onChange={(e) => setOptions(options.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} placeholder={t("Alternativa")} aria-label={t("Alternativa {letter}", { letter: LETTERS[i] })} maxLength={LIMITS.optionChars} />
              <AppInput value={o.description ?? ""} onChange={(e) => setOptions(options.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} placeholder={t("Descripción (opcional)")} aria-label={t("Descripción de {letter}", { letter: LETTERS[i] })} />
              <button className="mc-btn" onClick={() => setOptions(options.filter((_, j) => j !== i))} aria-label={t("Quitar alternativa {letter}", { letter: LETTERS[i] })}>{t("Quitar")}</button></div>
          ))}
          {options.length < LIMITS.options && <button className="mc-btn" onClick={() => setOptions([...options, { label: "" }])}>{t("+ Agregar alternativa")}</button>}
        </div>
      </Field>
      <div className="dc-form-grid">
        <Field label={t("Prioridad")}><AppSelect value={priority} onChange={(v) => setPriority(v as Priority)} aria-label={t("Prioridad")}>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</AppSelect></Field>
        <Field label={t("Workspace (opcional)")}><AppSelect value={ws} onChange={setWs} aria-label="Workspace"><option value="">{t("Sin workspace")}</option>{wsOpts.map((w) => <option key={w} value={w}>{wsText(w)}</option>)}</AppSelect></Field>
        <Field label={t("Sesión (opcional)")}><AppSelect value={session} onChange={setSession} aria-label={t("Sesión")}><option value="">{t("Sin sesión")}</option>{sessions.map((s) => <option key={s.key} value={s.key}>{s.title.slice(0, 60)} · {wsText(s.workspace)}</option>)}</AppSelect></Field>
      </div>
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="dc-row"><button className="mc-btn" disabled={!valid || busy} onClick={() => void submit()}>{initial ? t("Guardar cambios") : t("Crear decisión")}</button><button className="mc-btn" onClick={onClose}>{t("Cancelar")}</button></div>
    </Dialog>
  );
}

// ---------------- detail ----------------

function observedBanner(d: Decision): { tone: "wait" | "closed" | "gone" | "manual"; text: string } {
  const o = d.observed;
  if (d.origin === "manual") return { tone: "manual", text: d.done ? t("Decisión manual marcada como resuelta.") : t("Decisión manual: no proviene de una sesión de Claude.") };
  if (o.status === "pending") return { tone: "wait", text: o.processEnded ? t("Pendiente, pero el proceso de Claude terminó: ya no se puede responder donde se preguntó.") : t("Claude sigue esperando una respuesta tuya en la sesión original.") };
  if (o.status === "unavailable") return { tone: "gone", text: o.lastSeen ? t("Ya no se observa (transcript podado o no disponible). Se muestra la copia que guardaste; la última vez estaba: {status}. No se puede saber si sigue pendiente.", { status: STATUS_LABEL[o.lastSeen].toLowerCase() }) : t("Ya no se observa (transcript podado o no disponible). Se muestra la copia que guardaste. No se puede saber si sigue pendiente.") };
  return { tone: "closed", text: t("{status} en la sesión: esta decisión ya no espera nada de vos.", { status: STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] }) };
}

/** Session id of a session key (`repoId|worktreeId|sessionId`): lets a decision whose session is no longer observed offer a resume. */
const savedSessionId = (key: string | null) => (key ? key.split("|").pop() ?? null : null);

export function DecisionDetail({ d, root, now, onNavigate, onEdit, onBack }: { d: Decision; root: string; now: number; onNavigate: (t: NavTarget) => void; onEdit: (d: Decision) => void; onBack: () => void }) {
  useLang();
  const api = useContext(ContinueContext);
  const run = useActions(root);
  const act = useCallback((p: Patch) => run(d, p), [run, d]);
  const tick = useNow();
  const [confirm, setConfirm] = useState<null | "archive" | "delete" | "forget">(null);
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => setPicked([]), [d.id]);
  useEffect(() => setConfirm(null), [d.id]);
  const banner = observedBanner(d);
  const toggle = (key: string, single: string | null) => setPicked((p) => (p.includes(key) ? p.filter((k) => k !== key) : [...p.filter((k) => single === null || !k.startsWith(single)), key]));
  const labelOf = (key: string): string | null => {
    const [qi, i] = key.split(":").map(Number);
    const o = d.questions[qi]?.options[i];
    const lab = o ? o.label : d.alternatives[i];
    return lab === undefined ? null : `${d.questions.length > 1 && o ? `P${qi + 1}-` : ""}${LETTERS[i] ?? i + 1}) ${lab.replace(/^[A-Za-z0-9][.):]\s+/, "").trim()}`;
  };
  const choiceLine = picked.length ? picked.map(labelOf).filter(Boolean).join("; ") : null;
  const waiting = d.eventAt !== null && d.open ? waitText(tick - d.eventAt) : null;
  const q = d.questions;
  const closedNote = d.origin === "observed" && d.observed.status !== "pending" && d.observed.status !== "unavailable" && (d.hasDraft || d.personal?.draft) ? t("Esta pregunta ya se cerró en la sesión (se respondió, se canceló o se reemplazó). Tu borrador se conserva por si lo necesitás.") : null;
  const asked = d.eventAt ? when(d.eventAt) : t("fecha desconocida");
  const doAfterConfirm = async (kind: "archive" | "delete" | "forget") => {
    setConfirm(null);
    if (kind === "archive") await act({ type: "archive", value: true });
    else await mutate(root, { type: "delete", id: d.id });
  };
  const toggleArchive = () => { if (d.archived) void act({ type: "archive", value: false }); else if (d.open && d.origin === "observed") setConfirm("archive"); else void act({ type: "archive", value: true }); };
  const sessionsInfo = d.session?.title ?? d.personal?.observed?.sessionTitle ?? "—";

  return (
    <div className="dc-detail-in">
      <button className="mc-btn dc-back" onClick={onBack}>{t("← Lista")}</button>
      <header className="dc-dhead">
        <div className="dc-badges">
          <span className={`dc-prio dc-prio-${d.priority}`}>{PRIORITY_LABEL[d.priority]}</span>
          <span className={`obs-att ${d.confidence === "inferred" ? "obs-att-inferred" : d.confidence === "confirmed" ? "obs-att-confirmed" : ""}`}>{d.confidence === "manual" ? t("Manual") : d.confidence === "inferred" ? t("Posible pregunta (inferida)") : d.confidence === "confirmed" ? t("Decisión confirmada") : t("Sin confirmar")}</span>
          <span className="dc-chip">{WORK_LABEL[d.work]}</span>
          {d.investigating && d.work !== "investigating" && <span className="dc-chip">{t("Investigando")}</span>}
          {d.hasDraft && d.work !== "draft" && <span className="dc-chip">{t("Con borrador")}</span>}
        </div>
        <h2 className="dc-title">{d.title}</h2>
      </header>

      <div className={`dc-banner dc-banner-${banner.tone}`} role="status">{banner.text}{waiting && <> <strong>{t("Espera: {time}.", { time: waiting })}</strong></>}</div>
      {d.snoozed && <div className="dc-banner dc-banner-snooze" role="status">{d.snoozedUntil === null ? t("Pospuesta sin fecha") : <>{t("Pospuesta hasta")} <strong>{when(d.snoozedUntil)}</strong> ({waitText(Math.max(0, d.snoozedUntil - tick))})</>}. {t("Es un recordatorio personal: Claude sigue esperando.")} <button className="linklike" onClick={() => void act({ type: "unsnooze" })}>{t("Cancelar postergación")}</button></div>}
      {d.personal?.snooze && d.personal.snooze.fired && !d.snoozed && d.open && <div className="dc-banner dc-banner-snooze" role="status">{d.personal.snooze.until ? t("La postergación venció a las {time}: vuelve a requerir tu atención.", { time: clockOf(d.personal.snooze.until) }) : t("La postergación venció: vuelve a requerir tu atención.")}</div>}

      <div className="dc-actions">
        <button className={`mc-btn${d.investigating ? " on" : ""}`} aria-pressed={d.investigating} onClick={() => void act({ type: "investigating", value: !d.investigating })} title={t("Marca que estás trabajando en esta decisión. Claude sigue esperando.")}>{d.investigating ? t("✓ Investigando") : t("Marcar como investigando")}</button>
        <label className="dc-inline muted small">{t("Prioridad")} <AppSelect size="compact" value={d.priority} onChange={(v) => void act({ type: "priority", value: v as Priority })} aria-label={t("Prioridad")}>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</AppSelect></label>
        {!d.archived && <SnoozeMenu d={d} act={(p) => void act(p)} />}
        <button className="mc-btn" onClick={toggleArchive}>{d.archived ? t("Recuperar") : t("Archivar")}</button>
        {d.session ? <TerminalControl s={d.session} api={api} variant="mc" /> : savedSessionId(d.sessionKey) ? <HistoricalTerminalControl h={{ id: savedSessionId(d.sessionKey)!, title: d.title, mtimeMs: 0 }} root={root} api={api} variant="mc" resumeLabel={t("Retomar sesión")} /> : <span className="mc-noterm" title={t("La sesión no se está observando ahora.")}>{t("Sin terminal en la app · sesión no observada")}</span>}
        {d.attentionId && d.session && <button className="mc-btn" onClick={() => onNavigate({ section: "mission", attention: d.attentionId! })} title={t("Abre la misma pregunta en el centro de atención de Mission Control.")}>{t("Ver en Mission Control")}</button>}
        {d.origin === "manual" && <>
          <button className="mc-btn" onClick={() => onEdit(d)}>{t("Editar")}</button>
          <button className="mc-btn" onClick={() => void act({ type: "done", value: !d.done })}>{d.done ? t("Reabrir") : t("Marcar resuelta")}</button>
          <button className="mc-btn" onClick={() => setConfirm("delete")}>{t("Eliminar")}</button>
        </>}
        {d.origin === "observed" && d.personal && <button className="mc-btn" onClick={() => setConfirm("forget")} title={t("Borra lo que guardaste de esta decisión (prioridad, borrador, postergación). No toca la pregunta.")}>{t("Quitar mis datos")}</button>}
      </div>
      {confirm === "archive" && <p className="mc-confirm"><span className="mc-warn">{t("Claude todavía espera una respuesta a esta pregunta. Archivar solo la oculta de tu lista: no la resuelve y seguirá visible en Mission Control.")}</span><button className="mc-btn" onClick={() => void doAfterConfirm("archive")}>{t("Archivar igualmente")}</button><button className="mc-btn" onClick={() => setConfirm(null)}>{t("Cancelar")}</button></p>}
      {confirm === "delete" && <p className="mc-confirm"><span className="mc-warn">{t("Se elimina la decisión manual con su borrador. No se puede deshacer.")}</span><button className="mc-btn" onClick={() => void doAfterConfirm("delete")}>{t("Eliminar")}</button><button className="mc-btn" onClick={() => setConfirm(null)}>{t("Cancelar")}</button></p>}
      {confirm === "forget" && <p className="mc-confirm"><span className="mc-warn">{t("Se borra tu prioridad, tu borrador y tu postergación de esta decisión. La pregunta de Claude no se toca.")}</span><button className="mc-btn" onClick={() => void doAfterConfirm("forget")}>{t("Quitar mis datos")}</button><button className="mc-btn" onClick={() => setConfirm(null)}>{t("Cancelar")}</button></p>}

      <dl className="dc-meta">
        <div><dt>{t("Agente")}</dt><dd>{agentText(d.agentLabel)}</dd></div>
        <div><dt>{t("Sesión")}</dt><dd title={d.sessionKey ?? ""}>{sessionsInfo}</dd></div>
        <div><dt>Workspace</dt><dd>{wsText(d.workspace)}</dd></div>
        <div><dt>Branch</dt><dd>{d.branch ?? t("desconocido")}</dd></div>
        <div><dt>{t("Fecha original")}</dt><dd>{asked}</dd></div>
        <div><dt>{t("Estado observado")}</dt><dd>{d.observed.status === "none" ? "—" : d.observed.status === "unavailable" ? t("No disponible") : STATUS_LABEL[d.observed.status]}</dd></div>
        <div><dt>{t("Confianza")}</dt><dd>{d.confidence === "manual" ? t("Manual") : CONFIDENCE_LABEL[d.confidence]}</dd></div>
        <div className="dc-meta-wide"><dt>{t("Motivo de detección")}</dt><dd>{d.observed.source}</dd></div>
      </dl>

      <section className="dc-sec" aria-label={t("Pregunta original")}>
        <h3>{t("Pregunta original")}</h3>
        {q.some((x) => x.text) ? q.map((x, i) => <div key={i} className="dc-q">{x.header && <div className="muted small">{x.header}</div>}<pre className="dc-quote">{x.text}</pre></div>) : <pre className="dc-quote">{d.excerpt || t("(sin texto)")}</pre>}
        {d.origin === "observed" && d.confidence === "inferred" && q.every((x) => !x.text) && <p className="muted small">{t("Es el cierre del mensaje del agente: se detectó por su texto y puede no ser una pregunta.")}</p>}
      </section>

      {(d.optionCount > 0) && (
        <section className="dc-sec" aria-label={t("Alternativas")}>
          <h3>{t("Alternativas originales")} <span className="muted small">· {d.optionCount} · {t("tildá las que elegís y se anotan en el borrador")}</span></h3>
          {q.some((x) => x.options.length) ? q.map((x, qi) => (
            <div key={qi} className="dc-optgroup">
              {q.length > 1 && <div className="muted small">{x.text}</div>}
              <ul className="dc-opts-list">{x.options.map((o, i) => (
                <li key={i} className={`dc-opt${qi === 0 && d.recommended === i ? " rec" : ""}${picked.includes(`${qi}:${i}`) ? " picked" : ""}`}><label><input type="checkbox" checked={picked.includes(`${qi}:${i}`)} onChange={() => toggle(`${qi}:${i}`, x.multiSelect ? null : `${qi}:`)} aria-label={t("Elegir {letter}", { letter: LETTERS[i] ?? i + 1 })} /><span className="dc-letter">{LETTERS[i] ?? i + 1}</span><div><div><strong>{o.label}</strong>{qi === 0 && d.recommended === i && <span className="dc-rec">{` · ${t("recomendada por el agente")}`}</span>}</div>{o.description && <div className="dc-opt-desc">{o.description}</div>}</div></label></li>
              ))}</ul>
              {x.multiSelect && <p className="muted small">{t("Admite elegir más de una.")}</p>}
            </div>
          )) : (
            <><ul className="dc-opts-list">{d.alternatives.map((a, i) => <li key={i} className={`dc-opt${d.recommended === i ? " rec" : ""}${picked.includes(`0:${i}`) ? " picked" : ""}`}><label><input type="checkbox" checked={picked.includes(`0:${i}`)} onChange={() => toggle(`0:${i}`, null)} aria-label={t("Elegir {letter}", { letter: LETTERS[i] ?? i + 1 })} /><span className="dc-letter">{LETTERS[i] ?? i + 1}</span><div>{a}{d.recommended === i && <span className="dc-rec">{` · ${t("recomendada por el agente")}`}</span>}</div></label></li>)}</ul>
              {d.origin === "observed" && <p className="muted small">{t("Alternativas extraídas del texto libre por el detector (inferidas). El texto original está arriba.")}</p>}</>
          )}
        </section>
      )}
      <DraftEditor key={d.id} d={d} act={act} closedNote={closedNote} choice={choiceLine} api={api} />
    </div>
  );
}
