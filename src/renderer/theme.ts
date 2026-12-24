import { useEffect, useState } from "react";

// Light / dark theme, VS Code style: an explicit choice, or "follow the system". The resolved theme is written on the root element
// (`data-theme`), which is all the CSS looks at, and announced with an event so canvases that cannot use CSS variables (the terminal)
// can restyle themselves.

export type ThemePref = "system" | "dark" | "light" | "matrix";
export type Theme = "dark" | "light";
export type Skin = "matrix";

const SKINS: readonly Skin[] = ["matrix"];
const isSkin = (v: unknown): v is Skin => SKINS.includes(v as Skin);

const KEY = "mateide.theme";
export const THEME_EVENT = "mateide-theme";

export function getPref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === "dark" || v === "light" || isSkin(v) ? v : "system";
  } catch {
    return "system";
  }
}

const systemDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;
// "Matrix" is a dark theme with its own palette: it resolves to "dark" (so every dark rule applies) and add a `data-skin`
// attribute that the CSS uses to override the colours.
export const resolve = (pref: ThemePref): Theme => (pref === "system" ? (systemDark() ? "dark" : "light") : isSkin(pref) ? "dark" : pref);

/** The palette applied on top of the light/dark theme, if any. */
export const currentSkin = (): Skin | null => {
  const skin = document.documentElement.dataset.skin;
  return isSkin(skin) ? skin : null;
};

/** The theme currently applied to the page. */
export const currentTheme = (): Theme => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

export function applyTheme(pref: ThemePref): Theme {
  const theme = resolve(pref);
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  if (isSkin(pref)) document.documentElement.dataset.skin = pref;
  else delete document.documentElement.dataset.skin;
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { pref, theme } }));
  return theme;
}

export function setPref(pref: ThemePref): Theme {
  try {
    if (pref === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    /* private mode: the choice just lasts this session */
  }
  return applyTheme(pref);
}

/** Call once before the first render, so the page never paints in the wrong theme. */
export function initTheme(): void {
  applyTheme(getPref());
  // "System" follows the OS live, including when it switches at sunset.
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (getPref() === "system") applyTheme("system");
  });
}

/** Current preference and resolved theme, re-rendering when either changes. */
export function useTheme(): { pref: ThemePref; theme: Theme; set: (p: ThemePref) => void } {
  const [state, setState] = useState(() => ({ pref: getPref(), theme: currentTheme() }));
  useEffect(() => {
    const on = () => setState({ pref: getPref(), theme: currentTheme() });
    window.addEventListener(THEME_EVENT, on);
    return () => window.removeEventListener(THEME_EVENT, on);
  }, []);
  return { ...state, set: (p) => void setPref(p) };
}
