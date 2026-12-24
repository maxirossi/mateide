import { Fragment, ReactNode, useEffect, useState } from "react";
import { Payload } from "./JsonView";
import { t } from "../i18n/index.ts";

// Small Markdown renderer for harness docs: headings, paragraphs, nested lists with task boxes, tables,
// fenced code, blockquotes, rules and inline code/bold/italic/links. No raw HTML is ever injected.

const openLink = (url: string) => void window.mate.openExternal(url);

/** Click handler for relative links, set by <Markdown onLink> for the duration of one render (all inline() calls are synchronous). */
let linkHandler: ((href: string) => void) | undefined;

/** Resolves a piece of inline code to a repo file (or null); set by <Markdown fileRef> like linkHandler. */
export interface FileRef { resolve: (text: string) => Promise<string | null>; open: (path: string) => void }
let fileRef: FileRef | undefined;

/** Inline code that turns into a link once it is found to be a file of the repo. */
function CodeRef({ text, fr }: { text: string; fr: FileRef }) {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void fr.resolve(text).then((p) => live && setPath(p)).catch(() => undefined);
    return () => { live = false; };
  }, [text, fr]);
  if (!path) return <code className="mono inline-code">{text}</code>;
  return <code className="mono inline-code file-ref" role="link" tabIndex={0} title={t("Abrir {path}", { path })} onClick={() => fr.open(path)} onKeyDown={(e) => e.key === "Enter" && fr.open(path)}>{text}</code>;
}

function inline(text: string, key = ""): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(!\[[^\]]*\]\([^)\s]+\))|(\[[^\]]+\]\([^)\s]+\))|(\*[^*\s][^*]*\*)|(https?:\/\/[^\s)<]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${key}${i++}`;
    if (m[1]) out.push(fileRef && /[./]/.test(tok) ? <CodeRef key={k} text={tok.slice(1, -1)} fr={fileRef} /> : <code key={k} className="mono inline-code">{tok.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(tok.slice(2, -2), k)}</strong>);
    else if (m[3]) {
      const alt = /^!\[([^\]]*)\]/.exec(tok)?.[1] ?? "";
      out.push(<span key={k} className="md-image" title={t("Imagen: se ve en GitHub")}>🖼 {alt || t("imagen")}</span>);
    } else if (m[4]) {
      const [, label, url] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok)!;
      const onLink = linkHandler;
      const relative = !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(url);
      out.push(
        /^https:\/\/github\.com\//.test(url) ? (
          <a key={k} href="#" onClick={(e) => { e.preventDefault(); openLink(url); }}>{label}</a>
        ) : relative && onLink ? (
          <a key={k} href="#" title={url} onClick={(e) => { e.preventDefault(); onLink(url); }}>{label}</a>
        ) : (
          <span key={k} className="md-link" title={url}>{label}</span>
        ),
      );
    } else if (m[5]) out.push(<em key={k}>{inline(tok.slice(1, -1), k)}</em>);
    else out.push(/^https:\/\/github\.com\//.test(tok) ? <a key={k} href="#" onClick={(e) => { e.preventDefault(); openLink(tok); }}>{tok}</a> : <span key={k} className="md-link">{tok}</span>);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const indentOf = (l: string) => l.length - l.trimStart().length;
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("-");
const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

interface Item { text: string; children: Item[]; ordered: boolean }

function renderItems(items: Item[], key: string): ReactNode {
  const ordered = items[0]?.ordered;
  const Tag = ordered ? "ol" : "ul";
  return (
    <Tag key={key} className="md-list">
      {items.map((it, i) => {
        const box = /^\[( |x|X)\]\s+(.*)$/.exec(it.text);
        return (
          <li key={i} className={box ? "md-task" : undefined}>
            {box && <input type="checkbox" checked={box[1] !== " "} readOnly aria-label={box[1] !== " " ? t("hecho") : t("pendiente")} />}
            {inline(box ? box[2] : it.text, `${key}-${i}-`)}
            {it.children.length > 0 && renderItems(it.children, `${key}-${i}`)}
          </li>
        );
      })}
    </Tag>
  );
}

/** Reads a list starting at `i`; nesting follows indentation. Returns the items and the next line index. */
function readList(lines: string[], start: number, base: number): [Item[], number] {
  const items: Item[] = [];
  let i = start;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m) break;
    const ind = m[1].length;
    if (ind < base) break;
    if (ind > base) {
      const [kids, next] = readList(lines, i, ind);
      if (items.length) items[items.length - 1].children.push(...kids);
      else items.push(...kids);
      i = next;
      continue;
    }
    const item: Item = { text: m[3], children: [], ordered: /^\d/.test(m[2]) };
    i++;
    // continuation lines of the same item (indented, not a new bullet)
    while (i < lines.length && lines[i].trim() && !LIST.test(lines[i]) && indentOf(lines[i]) > base) item.text += ` ${lines[i].trim()}`, i++;
    items.push(item);
  }
  return [items, i];
}

/** Set by <Markdown copyCode>: fenced blocks get their own "Copiar" button. Off by default, so other screens render as before. */
let codeCopy = false;
function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const pre = <pre className="md-code" data-lang={lang}>{code}</pre>;
  if (!codeCopy) return pre;
  return (
    <div className="md-code-wrap">
      {pre}
      <button type="button" className="md-code-copy" aria-label={t("Copiar este bloque de código")} onClick={() => void navigator.clipboard.writeText(code)}>{t("Copiar")}</button>
    </div>
  );
}

export function Markdown({ source, onLink, fileRef: fr, copyCode }: { source: string; onLink?: (href: string) => void; fileRef?: FileRef; copyCode?: boolean }) {
  linkHandler = onLink;
  codeCopy = copyCode === true;
  fileRef = fr;
  let text = source.replace(/\r\n/g, "\n");
  let front: string | null = null;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (fm) {
    front = fm[1];
    text = text.slice(fm[0].length);
  }
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const key = () => `b${n++}`;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = /^\s*(```+|~~~+)\s*([\w-]*)/.exec(line);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) buf.push(lines[i++]);
      i++;
      const code = buf.join("\n");
      out.push(
        fence[2].toLowerCase() === "json" ? (
          <Payload key={key()} text={code} className="md-code" />
        ) : fence[2].toLowerCase() === "mermaid" ? (
          <div key={key()} className="md-mermaid">
            <p className="muted small">{t("Diagrama Mermaid: se dibuja en GitHub (botón «Abrir en GitHub»). Acá se ve su código.")}</p>
            <pre className="md-code" data-lang="mermaid">{code}</pre>
          </div>
        ) : (
          <CodeBlock key={key()} code={code} lang={fence[2] || undefined} />
        ),
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const L = Math.min(h[1].length, 6);
      const Tag = `h${L}` as "h1";
      out.push(<Tag key={key()} className="md-h">{inline(h[2])}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(<hr key={key()} />); i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(cells(lines[i++]));
      out.push(
        <div key={key()} className="md-table-wrap">
          <table className="md-table">
            <thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r, j) => <tr key={j}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(<blockquote key={key()} className="md-quote">{inline(buf.join(" "))}</blockquote>);
      continue;
    }
    if (LIST.test(line)) {
      const [items, next] = readList(lines, i, indentOf(line));
      out.push(renderItems(items, key()));
      i = next;
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i]) && !LIST.test(lines[i]) && !(lines[i].includes("|") && isTableSep(lines[i + 1] ?? ""))) buf.push(lines[i++].trim());
    out.push(<p key={key()}>{buf.map((b, j) => <Fragment key={j}>{j > 0 && " "}{inline(b, `p${j}-`)}</Fragment>)}</p>);
  }

  return (
    <div className="md">
      {front && (
        <details className="md-front">
          <summary>Frontmatter</summary>
          <pre>{front}</pre>
        </details>
      )}
      {out}
    </div>
  );
}
