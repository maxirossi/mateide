import { useEffect, useState } from "react";
import type { ClaudeAccount } from "../shared";
import { t } from "../i18n/index.ts";

// Status bar: the Claude account in use. Read again when the window gets the focus and every minute, to follow a /login.

export function ClaudeAccountItem() {
  const [account, setAccount] = useState<ClaudeAccount | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void window.mate.claudeAccount().then((a) => alive && setAccount(a));
    load();
    window.addEventListener("focus", load);
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      window.removeEventListener("focus", load);
      clearInterval(t);
    };
  }, []);
  if (!account) return null;
  if (!account.loggedIn) return <span className="sb-item" title={t("Iniciá sesión con /login dentro de claude")}>{t("Claude: sin sesión")}</span>;
  const label = account.email ?? account.method ?? t("sesión activa");
  const detail = [account.org, account.plan && t("plan {plan}", { plan: account.plan })].filter(Boolean).join(" · ");
  return (
    <button className="sb-item" onClick={() => void navigator.clipboard.writeText(label)} title={`${t("Cuenta de Claude Code: {label}", { label })}${detail ? `\n${detail}` : ""}\n${t("Clic para copiar")}`}>
      Claude: {label}
    </button>
  );
}
