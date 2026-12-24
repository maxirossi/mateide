import { getLang, t } from "../i18n/index.ts";

/** Always-visible language switcher, next to the theme one. */
export function LangButton() {
  const es = getLang() === "es";
  return (
    <button className="theme-btn" onClick={() => window.mate.setLang(es ? "en" : "es")} title={t("Cambiar el idioma")}>
      <span className="nav-icon">{es ? "ES" : "EN"}</span>
      <span className="nav-label">{es ? "Idioma: Español" : "Language: English"}</span>
    </button>
  );
}
