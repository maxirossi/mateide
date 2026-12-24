import { t } from "../i18n/index.ts";
import { Dialog } from "./Dialog";

export const COMPANY_URL = "https://matelabs.site";

export function AboutDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title={t("Acerca de MateIDE")} onClose={onClose}>
      <p><strong>MateIDE</strong> {window.mate.version}</p>
      <p>{t("IDE de escritorio pensado para trabajar con Claude Code: terminal, archivos, git, GitHub, notas y agentes.")}</p>
      <p>{t("Un proyecto de MateLabs.")} <button onClick={() => window.mate.openExternal(COMPANY_URL)}>matelabs.site</button></p>
      <p className="muted">{t("Código abierto bajo licencia MIT.")} © 2026 Maximiliano Rossi</p>
    </Dialog>
  );
}
