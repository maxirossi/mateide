import { Fragment, ReactNode } from "react";

const MAX_PARAGRAPH = 260;

/** Undoes YAML/JSON-style escapes left in frontmatter strings (\" \n \t \\) and normalizes whitespace. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, " ")
    .replace(/\\(["'`])/g, "$1")
    .replace(/\\\\/g, "\\")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/**
 * Splits text into readable paragraphs: keeps explicit line breaks, otherwise breaks at sentence ends
 * (a period followed by a capital letter, so ".env.example" or "e.g. foo" stay intact) and groups
 * sentences until a paragraph is about MAX_PARAGRAPH characters.
 */
export function toParagraphs(raw: string): string[] {
  const out: string[] = [];
  for (const block of cleanText(raw).split(/\n+/)) {
    const sentences = block.split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/);
    let cur = "";
    for (const s of sentences) {
      if (cur && cur.length + s.length > MAX_PARAGRAPH) {
        out.push(cur);
        cur = s;
      } else {
        cur = cur ? `${cur} ${s}` : s;
      }
    }
    if (cur) out.push(cur);
  }
  return out.filter(Boolean);
}

/** `inline code` → <code>; everything else stays plain text. */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`)/g).map((part, i) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={i} className="mono inline-code">{part.slice(1, -1)}</code>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** Readable rendering of a long description: unescaped, split into paragraphs, with inline code. */
export function Prose({ text, className }: { text: string; className?: string }) {
  const paragraphs = toParagraphs(text);
  if (paragraphs.length === 0) return null;
  return (
    <div className={`prose ${className ?? ""}`}>
      {paragraphs.map((p, i) => <p key={i}>{inline(p)}</p>)}
    </div>
  );
}
