import { useEffect, useMemo, useRef } from "react";
import hljs from "highlight.js/lib/core";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import sql from "highlight.js/lib/languages/sql";
import bash from "highlight.js/lib/languages/bash";
import python from "highlight.js/lib/languages/python";
import css from "highlight.js/lib/languages/css";
import markdown from "highlight.js/lib/languages/markdown";
import kotlin from "highlight.js/lib/languages/kotlin";
import groovy from "highlight.js/lib/languages/groovy";
import ini from "highlight.js/lib/languages/ini";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import { t } from "../i18n/index.ts";

// Read-only code view in the style of an editor: line numbers, syntax colours, no wrapping, horizontal scroll.
// Colours come from CSS variables (VS Code Light+/Dark+ palettes), so the theme switch needs no re-render.

const LANGS: Record<string, unknown> = { java, javascript, typescript, json, xml, yaml, sql, bash, python, css, markdown, kotlin, groovy, ini, dockerfile, diff, go };
for (const [name, def] of Object.entries(LANGS)) hljs.registerLanguage(name, def as Parameters<typeof hljs.registerLanguage>[1]);

const BY_EXT: Record<string, string> = {
  java: "java", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", json: "json", jsonc: "json",
  xml: "xml", html: "xml", htm: "xml", svg: "xml", pom: "xml", yaml: "yaml", yml: "yaml", sql: "sql", sh: "bash", bash: "bash", zsh: "bash", py: "python",
  css: "css", md: "markdown", kt: "kotlin", kts: "kotlin", gradle: "groovy", groovy: "groovy", properties: "ini", ini: "ini", toml: "ini", env: "ini",
  diff: "diff", patch: "diff", go: "go",
};
const BY_NAME: Record<string, string> = { dockerfile: "dockerfile", makefile: "bash", ".gitignore": "ini" };
const MAX_HIGHLIGHT_LINES = 6000; // beyond this a file is shown plain: highlighting it would stall the window

export function languageOf(path: string): string | null {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  return BY_NAME[name] ?? BY_EXT[name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : ""] ?? null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Splits highlighted HTML at line breaks, closing the open <span>s at the end of each line and reopening them on the next. */
function perLine(html: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  let cur = "";
  for (const part of html.split(/(<\/?span[^>]*>|\n)/)) {
    if (part === "\n") {
      out.push(cur + "</span>".repeat(open.length));
      cur = open.join("");
    } else if (part.startsWith("<span")) {
      open.push(part);
      cur += part;
    } else if (part === "</span>") {
      open.pop();
      cur += part;
    } else cur += part;
  }
  out.push(cur + "</span>".repeat(open.length));
  return out;
}

export function CodeView({ text, path, language, mark }: { text: string; path: string; language?: string | null; /** Lines to highlight (1-based, inclusive); the first one is scrolled into view. */ mark?: { start: number; end: number } | null }) {
  const lines = useMemo(() => {
    const body = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
    const lang = language === undefined ? languageOf(path) : language;
    const count = body.split("\n").length;
    if (!lang || count > MAX_HIGHLIGHT_LINES) return body.split("\n").map(esc);
    try {
      return perLine(hljs.highlight(body, { language: lang, ignoreIllegals: true }).value);
    } catch {
      return body.split("\n").map(esc);
    }
  }, [text, path, language]);
  const width = String(lines.length).length;
  const markRef = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    markRef.current?.scrollIntoView({ block: "center" });
  }, [mark?.start, mark?.end, text]);
  return (
    <div className="code-view" role="region" aria-label={t("Código de {path}", { path })}>
      <table>
        <tbody>
          {lines.map((html, i) => (
            <tr key={i} ref={mark && i + 1 === mark.start ? markRef : undefined} className={mark && i + 1 >= mark.start && i + 1 <= mark.end ? "code-mark" : undefined}>
              <td className="code-ln" style={{ minWidth: `${width + 1}ch` }} aria-hidden="true">{i + 1}</td>
              <td className="code-line" dangerouslySetInnerHTML={{ __html: html || "&nbsp;" }} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
