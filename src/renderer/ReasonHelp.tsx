import type { DelegationReason } from "../shared";
import { REASON_HINT, REASON_LABEL } from "./delegation";

const ORDER: DelegationReason[] = ["exploration", "verifier", "parallel-writers", "unclear"];

/** ⓘ button that opens a popover explaining each way an agent can be invoked. */
export function ReasonHelp() {
  return (
    <details className="help">
      <summary aria-label="Qué significa cada tipo de invocación" title="Qué significa cada tipo">ⓘ</summary>
      <div className="help-pop">
        {ORDER.map((r) => (
          <p key={r}>
            <strong>{REASON_LABEL[r]}</strong>
            <br />
            <span className="muted">{REASON_HINT[r]}</span>
          </p>
        ))}
        <p className="muted small">Se infiere del nombre del agente y del momento en que se lanzó; el transcript no guarda el motivo real. Todas las delegaciones las lanza la sesión principal.</p>
      </div>
    </details>
  );
}
