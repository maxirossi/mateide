// "Citar": turns selected text into what gets pasted in the terminal. Pure, so it is testable.
import { t } from "../i18n/index.ts";

/** More than this is cut: a quote is a passage, not a whole file, and a huge paste freezes a terminal. */
export const QUOTE_MAX_CHARS = 20_000;

/**
 * `claude` is true when the target terminal runs a Claude session: there the text becomes a Markdown quote (every line prefixed with "> ")
 * followed by a blank line so the person keeps typing below it. In a plain shell a leading ">" would redirect output into a file, so the
 * text goes in as it is. It never ends with a newline in the shell case: nothing runs until the person presses Enter.
 */
export function formatQuote(text: string, claude: boolean): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim();
  if (!clean) return "";
  const body = clean.length > QUOTE_MAX_CHARS ? `${clean.slice(0, QUOTE_MAX_CHARS)}\n${t("[…cortado]")}` : clean;
  if (!claude) return body;
  return `${body.split("\n").map((l) => (l.trim() === "" ? ">" : `> ${l}`)).join("\n")}\n\n`;
}
