import { useRef, useState } from "react";
import { Icon, Monitor, Moon, SquareTerminal, Sun } from "./icons";
import { ContextMenu, type MenuItem } from "./Tabs";
import { useTheme, type ThemePref } from "./theme";
import { t } from "../i18n/index.ts";

const LABEL: Record<ThemePref, string> = { light: "Claro", dark: "Oscuro", matrix: "Matrix", system: "Seguir al sistema" };

/** Always-visible theme switcher (like VS Code's manage menu): shows the theme in use and lets you pick light, dark or system. */
export function ThemeButton() {
  const { pref, theme, set } = useTheme();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const open = () => {
    const r = btn.current?.getBoundingClientRect();
    if (r) setMenu({ x: r.left, y: r.top - 4 - 4 * 28 - 12 });
  };
  const item = (p: ThemePref): MenuItem => ({ label: `${pref === p ? "✓" : " "}  ${t(LABEL[p])}`, onClick: () => set(p) });
  return (
    <>
      <button ref={btn} className="theme-btn" onClick={open} aria-haspopup="menu" aria-label={t("Tema de color: {name}. Cambiar", { name: t(LABEL[pref]) })} title={t("Cambiar el tema de color")}>
        <span className="nav-icon"><Icon icon={pref === "matrix" ? SquareTerminal : theme === "dark" ? Moon : Sun} /></span>
        <span className="nav-label">{pref === "system" ? (theme === "dark" ? t("Tema: Sistema (oscuro)") : t("Tema: Sistema (claro)")) : t("Tema: {name}", { name: t(LABEL[pref]) })}</span>
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={[item("light"), item("dark"), item("matrix"), item("system")]} onClose={() => setMenu(null)} />}
    </>
  );
}
