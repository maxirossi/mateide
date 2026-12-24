import { useMemo, useState } from "react";
import type { ObservedSession } from "../shared";
import type { ContinueApi } from "./Continue";
import { historicalAction, terminalAction, type TerminalAction } from "./missionModel";
import { Icon, ICON_SIZE, SquareTerminal } from "./icons";

// The one place that decides what a "terminal" button does for an observed session, used by Mission Control and Live Tasks alike.
// The rules live in `terminalAction` (missionModel.ts): focusing an open terminal never runs anything; resuming is a separate,
// explicit click, only offered when the session is verifiably not running elsewhere, and it asks again when that is not certain.

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export type TerminalVariant = "mc" | "mc-compact" | "icon" | "button";

export function TerminalControl({ s, api, variant, focusLabel, resumeLabel, takeOver }: { s: ObservedSession; api: ContinueApi | null; variant: TerminalVariant; focusLabel?: string; resumeLabel?: string; /** An explicit "retomar tarea" button: also offered (with a confirmation) when the session looks live outside the app. */ takeOver?: boolean }) {
  const act = useMemo(() => terminalAction(s, api?.inTerminal ?? [], { takeOver }), [s, api?.inTerminal, takeOver]);
  return <ActionButton act={act} id={s.id} title={s.title} api={api} variant={variant} focusLabel={focusLabel} resumeLabel={resumeLabel} />;
}

/** A session known only from its saved summary: same buttons, same confirmation, the policy of `historicalAction`. */
export function HistoricalTerminalControl({ h, root, api, variant = "button", focusLabel, resumeLabel, onAction }: { h: { id: string; title: string; mtimeMs: number }; root: string; api: ContinueApi | null; variant?: TerminalVariant; focusLabel?: string; resumeLabel?: string; /** Called after the person moved to a terminal (e.g. to close a dialog). */ onAction?: () => void }) {
  const observed = api?.observed ?? [];
  // `now` is read when the action is computed (a render), never on a timer: the answer only has to be right when the person looks at it.
  const act = useMemo(() => historicalAction(h, observed, api?.inTerminal ?? [], root, Date.now()), [h.id, h.mtimeMs, observed, api?.inTerminal, root]); // eslint-disable-line react-hooks/exhaustive-deps
  return <ActionButton act={act} id={h.id} title={h.title} api={api} variant={variant} focusLabel={focusLabel} resumeLabel={resumeLabel} onAction={onAction} />;
}

function ActionButton({ act, id, title, api, variant, focusLabel = "Ir a la terminal", resumeLabel = "Retomar", onAction }: { act: TerminalAction; id: string; title: string; api: ContinueApi | null; variant: TerminalVariant; focusLabel?: string; resumeLabel?: string; onAction?: () => void }) {
  const [confirm, setConfirm] = useState(false);
  if (!api) return null;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const mc = variant === "mc" || variant === "mc-compact";
  const compact = variant === "mc-compact";

  if (act.kind === "focus") {
    const focus = (e: { stopPropagation: () => void }) => { stop(e); api.goTerminal(id); onAction?.(); };
    if (variant === "icon") return <button className="icon-btn obs-icon" title="Ir a la terminal de esta sesión" aria-label={focusLabel} onClick={focus}><Icon icon={SquareTerminal} size={ICON_SIZE.action} /></button>;
    if (mc) return <button className="mc-btn" onClick={focus} title="Enfoca la pestaña de esta sesión. No escribe ni envía nada."><Icon icon={SquareTerminal} size={ICON_SIZE.action - 3} /> {compact ? "Terminal" : "Ir a terminal"}</button>;
    return <button onClick={focus} title="Enfoca la terminal de la sesión. No escribe ni envía nada.">{focusLabel}</button>;
  }

  if (act.kind === "none") {
    if (variant === "icon") return <span className="obs-noterm" title={act.reason} aria-label={`Sin terminal: ${act.reason}`}><Icon icon={SquareTerminal} size={ICON_SIZE.action} /></span>;
    if (mc) return <span className="mc-noterm" title={act.reason}>{compact ? "Sin terminal" : `Sin terminal en la app · ${act.reason}`}</span>;
    return <span className="muted small" title={act.reason}>Sin terminal en la app · {act.reason}</span>;
  }

  const go = () => { api.run(act.command, `↻ ${short(title, 30)}`, act.cwd); onAction?.(); };
  const tip = `Sin terminal abierta en la app. Retoma la sesión con ${act.command} en ${act.cwd}. Es una acción aparte: seleccionar una fila nunca la ejecuta.`;
  if (confirm) {
    return (
      <span className={mc ? "mc-confirm" : "obs-confirm"} onClick={stop}>
        <span className={mc ? "mc-warn" : "muted small"}>{act.warn}</span>
        <button className={mc ? "mc-btn" : undefined} onClick={() => { setConfirm(false); go(); }}>Retomar igualmente</button>
        <button className={mc ? "mc-btn" : undefined} onClick={() => setConfirm(false)}>Cancelar</button>
      </span>
    );
  }
  const click = (e: { stopPropagation: () => void }) => { stop(e); if (act.warn) setConfirm(true); else go(); };
  if (variant === "icon") return <button className="icon-btn obs-icon" title={tip} aria-label="Retomar en terminal" onClick={click}><Icon icon={SquareTerminal} size={ICON_SIZE.action} /></button>;
  if (mc) return <button className="mc-btn mc-resume" onClick={click} title={tip}>↻ Retomar sesión</button>;
  return <button onClick={click} title={tip}>{resumeLabel}</button>;
}
