import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AssistantConversation, AssistantEvent, AssistantMessage, AssistantSummary } from "../shared";
import { Markdown, FileRef } from "./Markdown";
import { resolveRepoFile } from "./QuickOpen";
import { Activity } from "./Widgets";
import { locale, t } from "../i18n/index.ts";

// "Asistente": chat about the opened repo. The answers come from Claude reading its code and docs (main/assistant.ts); here it is just the conversation: history on the left, messages on the right.

const SUGGESTIONS = ["¿Cómo está organizado este proyecto?", "¿Cómo lo levanto y cómo corro los tests?", "¿Dónde se maneja la lógica principal y cómo fluye una request?", "¿Qué agentes y comandos de Claude tiene configurados el repo?", "¿Qué haría falta tocar para agregar una funcionalidad nueva?"];

const when = (ms: number) => new Date(ms).toLocaleString(locale(), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function Bubble({ m, fr }: { m: AssistantMessage; fr?: FileRef }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard.writeText(m.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  if (m.role === "user") return <div className="as-msg as-user"><div className="as-bubble">{m.text}</div></div>;
  return (
    <div className="as-msg as-bot">
      <div className="as-avatar" aria-hidden="true">✦</div>
      <div className="as-content">
        <Markdown source={m.text} fileRef={fr} />
        {m.incomplete && <p className="muted small">{t("Respuesta incompleta.")}</p>}
        <div className="as-tools"><button className="linklike-btn" onClick={copy}>{copied ? t("Copiado ✓") : t("Copiar")}</button></div>
      </div>
    </div>
  );
}

export function AssistantView({ root, branch, onOpenFile }: { root: string; branch: string | null; onOpenFile: (path: string) => void }) {
  const fr = useMemo<FileRef>(() => ({ resolve: (t) => resolveRepoFile(root, branch, t), open: onOpenFile }), [root, branch, onOpenFile]);
  const [list, setList] = useState<AssistantSummary[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [live, setLive] = useState<string | null>(null); // text of the answer being written
  const [tool, setTool] = useState("");
  const [error, setError] = useState("");
  const [input, setInput] = useState("");
  const [showHistory, setShowHistory] = useState(true);
  const convRef = useRef<string | null>(null);
  convRef.current = convId;
  const bottom = useRef<HTMLDivElement>(null);
  const busy = live !== null;

  const refreshList = useCallback(() => void window.mate.assistantList(root).then(setList), [root]);
  const load = useCallback(
    (id: string) =>
      void window.mate.assistantGet(root, id).then((c: AssistantConversation | null) => {
        if (c && convRef.current === id) setMessages(c.messageList);
      }),
    [root],
  );

  useEffect(() => {
    setConvId(null);
    setMessages([]);
    setLive(null);
    refreshList();
  }, [root, refreshList]);

  useEffect(
    () =>
      window.mate.onAssistantEvent((ev: AssistantEvent) => {
        if (ev.convId !== convRef.current) {
          if (ev.kind === "done" || ev.kind === "error") refreshList();
          return;
        }
        if (ev.kind === "delta") setLive((t) => (t ?? "") + ev.text);
        else if (ev.kind === "tool") setTool(ev.text);
        else {
          if (ev.kind === "error") setError(ev.text);
          setLive(null);
          setTool("");
          load(ev.convId);
          refreshList();
        }
      }),
    [load, refreshList],
  );

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length, live, tool]);

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    setError("");
    setInput("");
    setMessages((m) => [...m, { role: "user", text: q, at: Date.now() }]);
    setLive("");
    const r = await window.mate.assistantSend(root, convId, q);
    if ("error" in r) {
      setLive(null);
      setError(r.error);
      return;
    }
    if (!convId) {
      convRef.current = r.convId;
      setConvId(r.convId);
    }
    refreshList();
  };

  const open = (id: string) => {
    if (busy) return;
    setError("");
    setConvId(id);
    convRef.current = id;
    setMessages([]);
    load(id);
  };
  const fresh = () => {
    if (busy) return;
    setConvId(null);
    convRef.current = null;
    setMessages([]);
    setError("");
  };
  const remove = (id: string) => void window.mate.assistantDelete(root, id).then((l) => { setList(l); if (id === convId) fresh(); });

  return (
    <div className="as-page">
      {showHistory && (
        <aside className="as-history">
          <button className="primary as-new" onClick={fresh} disabled={busy}>{t("+ Nueva conversación")}</button>
          <ul className="plain">
            {list.map((c) => (
              <li key={c.id} className={c.id === convId ? "sel" : ""}>
                <button className="as-conv" onClick={() => open(c.id)} title={c.title}>
                  <span>{c.title}</span>
                  <span className="muted small">{when(c.updatedAt)}</span>
                </button>
                <button className="as-del" onClick={() => remove(c.id)} aria-label={t("Borrar conversación")} title={t("Borrar")}>✕</button>
              </li>
            ))}
            {list.length === 0 && <li className="muted small as-empty-list">{t("Todavía no hay conversaciones.")}</li>}
          </ul>
        </aside>
      )}
      <section className="as-chat">
        <div className="as-top">
          <button className="linklike-btn" onClick={() => setShowHistory((v) => !v)}>{showHistory ? t("Ocultar historial") : t("Historial")}</button>
          <strong>{t("Asistente")}</strong>
          <span className="muted small">{t("Responde leyendo el código y los docs del repositorio. Solo lectura.")}</span>
        </div>
        <div className="as-scroll">
          {messages.length === 0 && live === null ? (
            <div className="as-welcome">
              <h2>{t("¿En qué te ayudo con este proyecto?")}</h2>
              <p className="muted">{t("Preguntame lo que no tengas claro del código o de cómo se trabaja en el repo. Leo los archivos y te respondo citando dónde lo encontré.")}</p>
              <div className="as-suggest">{SUGGESTIONS.map((s) => <button key={s} onClick={() => void send(t(s))}>{t(s)}</button>)}</div>
            </div>
          ) : (
            <div className="as-thread">
              {messages.map((m, i) => <Bubble key={i} m={m} fr={fr} />)}
              {live !== null && (
                <div className="as-msg as-bot">
                  <div className="as-avatar" aria-hidden="true">✦</div>
                  <div className="as-content">
                    {live ? <Markdown source={live} fileRef={fr} /> : <p className="muted">{t("Pensando…")}</p>}
                    {tool && <p className="muted small mono">{tool}</p>}
                    <Activity />
                  </div>
                </div>
              )}
              {error && <p className="error">{error}</p>}
              <div ref={bottom} />
            </div>
          )}
        </div>
        <form className="as-input" onSubmit={(e) => { e.preventDefault(); void send(input); }}>
          <textarea
            value={input}
            rows={2}
            placeholder={t("Escribí tu duda… (Enter envía, Shift+Enter nueva línea)")}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          {busy ? <button type="button" onClick={() => convId && void window.mate.assistantStop(convId)}>{t("Detener")}</button> : <button type="submit" className="primary" disabled={!input.trim()}>{t("Enviar")}</button>}
        </form>
      </section>
    </div>
  );
}
