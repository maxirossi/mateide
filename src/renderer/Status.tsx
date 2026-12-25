import { createContext, useContext, useEffect } from "react";
import { t } from "../i18n/index.ts";

type SetInfo = (items: string[] | null) => void;
const Ctx = createContext<SetInfo>(() => {});
export const StatusProvider = Ctx.Provider;

/** A view reports short facts about itself (file size, counts…) for the right side of the status bar. */
export function useStatusInfo(items: (string | false | null | undefined)[]): void {
  const set = useContext(Ctx);
  const clean = items.filter((x): x is string => !!x);
  const key = clean.join("\u0000");
  useEffect(() => {
    set(clean);
    return () => set(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, set]);
}

/** "hace 2 días" style age for a past timestamp. */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  const units: [number, string, string][] = [[31_536_000, "hace {n} año", "hace {n} años"], [2_592_000, "hace {n} mes", "hace {n} meses"], [86_400, "hace {n} día", "hace {n} días"], [3600, "hace {n} hora", "hace {n} horas"], [60, "hace {n} minuto", "hace {n} minutos"]];
  for (const [secs, one, many] of units) {
    if (s >= secs) {
      const n = Math.floor(s / secs);
      return t(n === 1 ? one : many, { n });
    }
  }
  return t("hace un momento");
}

export const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);
export const homeShort = (p: string) => p.replace(/^(\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, "~");

/** "1 sesión" / "2 sesiones". */
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
