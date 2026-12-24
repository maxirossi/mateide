import { InputHTMLAttributes, TextareaHTMLAttributes, forwardRef, useRef } from "react";
import { Icon, Search, X } from "./icons";
import { t } from "../i18n/index.ts";

// Text fields of the IDE: same tokens (--ide-field-*) as AppSelect, same two sizes (compact 28px / default 32px).
// They are thin wrappers over the native elements, so value, defaultValue, refs, name, required, autoComplete, IME and
// undo/paste keep working untouched; only the look and the search/clear affordance are added.

type Size = { size?: "compact" | "default" };
const cls = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

export const AppInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & Size & { invalid?: boolean }>(function AppInput({ size = "default", invalid, className, ...rest }, ref) {
  return <input ref={ref} aria-invalid={invalid || undefined} {...rest} className={cls("app-field", size, invalid && "invalid", className)} />;
});

export const AppTextarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }>(function AppTextarea({ invalid, className, ...rest }, ref) {
  return <textarea ref={ref} aria-invalid={invalid || undefined} {...rest} className={cls("app-field app-textarea", invalid && "invalid", className)} />;
});

/** Search box: magnifier, and a clear button that returns the focus to the input. `onClear` runs the same state change as emptying it by hand. */
export function AppSearchInput({ size = "compact", value, onChange, onClear, className, "aria-label": ariaLabel, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "value" | "onChange" | "type"> & Size & { value: string; onChange: (value: string) => void; onClear?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <span className={cls("app-search", size, className)}>
      <Icon icon={Search} size={14} className="app-search-icon" />
      <input ref={input} type="search" {...rest} aria-label={ariaLabel ?? rest.placeholder} value={value} onChange={(e) => onChange(e.target.value)} className="app-field" />
      {value && (
        <button type="button" className="app-search-clear" aria-label={t("Limpiar búsqueda")} onClick={() => { (onClear ?? (() => onChange("")))(); input.current?.focus(); }}>
          <Icon icon={X} size={14} />
        </button>
      )}
    </span>
  );
}
