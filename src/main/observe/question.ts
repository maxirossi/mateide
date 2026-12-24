import { clip } from "../transcript";
import { t as tr } from "../../i18n/index.ts";

// Deterministic, local detector of "this closing message asks the person for a decision". It never claims certainty: whatever it
// finds is reported as inferred, with the signals that matched so the screen can say why. No model calls, no network.
//
// How it avoids the obvious false positives instead of just looking for "?":
//  1. Only PROSE is analysed: fenced and indented code, inline code, quoted lines (>), tables, log lines and tags are removed first.
//  2. Only the CLOSING of the message counts (its last paragraphs). A question asked in the middle and answered further on is not a request.
//  3. A decision needs more than a question mark: at least one phrase that asks for a choice, a confirmation or a go-ahead
//     (es/en), and the score has to reach a threshold. A lone "?" or a list of alternatives alone never reaches it.
//  4. Courtesy closers ("¿algo más?", "let me know if you have questions") and rhetorical questions followed by their own answer
//     subtract from the score.
// All of it is data (`DEFAULT_QUESTION_CONFIG`): weights, patterns and the threshold can be overridden by the caller.

export interface QuestionSignal {
  tag: string;
  /** Matched against the closing text, lower-cased and without accents. */
  re: RegExp;
  weight: number;
}

export interface QuestionConfig {
  threshold: number;
  /** How many prose paragraphs at the end of the message are "the closing". */
  closingParagraphs: number;
  closingChars: number;
  /** More prose than this after the last question mark means the agent went on after asking. */
  maxAfterQuestionChars: number;
  /** Enumerated alternatives are looked for in this many prose lines at the end. */
  alternativeLines: number;
  positive: QuestionSignal[];
  negative: QuestionSignal[];
}

const P = (tag: string, re: RegExp, weight = 3): QuestionSignal => ({ tag, re, weight });

export const DEFAULT_QUESTION_CONFIG: QuestionConfig = {
  threshold: 5,
  closingParagraphs: 2,
  closingChars: 900,
  maxAfterQuestionChars: 320,
  alternativeLines: 30,
  positive: [
    P("pide elegir", /\bcual(es)? (de (las|los|estas|estos|ellas|ellos)|prefer|eleg|opcion|alternativa|enfoque|camino|quer)|\bque (opcion|alternativa|enfoque|camino) (prefer|eleg|quer|va)|\b(elegi|elegis|elegir|eleg[ií]|elijas|elige)\b/),
    P("pregunta preferencia", /\bprefer(is|es|iria|irias|ir[ií]as)\b|\bprefieres\b/),
    P("pide aprobación", /\bapro(bas|bar|bar[ií]as|ues|ueba|bacion)\b|\bapruebas\b/),
    P("pide confirmación", /\bconfirm(as|es|ame|a si|ar si)\b|\bme confirmas\b/),
    P("ofrece hacer algo", /\b(queres|quieres) que\b/),
    P("pregunta si avanzar", /(^|[¿\s])(avanzo|sigo|continuo|continuamos|procedo|seguimos|arranco|empiezo|aplico|implemento|le doy|doy)\b[^?]{0,70}\?/),
    P("pide que indique", /\b(decime|dime|avisame|indicame|contame)\b[^.?!]{0,40}\b(cual|que|si|como)\b/),
    // An explicit request does not need a question mark to be one.
    P("pide una decisión", /\bnecesito que (me )?(elijas|elegis|confirmes|decidas|digas|indiques|aprueb|defin|respond)/, 5),
    P("pide información", /\bnecesito saber\b/),
    P("espera respuesta", /\b(esperando|espero|quedo a la espera de) (tu|su|una|la|el) (respuesta|confirmacion|aprobacion|decision|ok|visto bueno|indicacion)/, 5),
    P("pide el visto bueno", /\bdame (el )?(ok|visto bueno)\b|\bsi (te|le) (parece|cierra)\b|\bte parece(n)? bien\b/),
    P("which … prefer", /\bwhich (one|option|approach|alternative|path|of (these|the)|way)\b[^?]{0,70}\b(prefer|want|like|choose|pick|go with|use|take)\b/),
    P("do you prefer", /\b(do you|would you) (prefer|like|want)\b/),
    P("should I proceed", /\b(should|shall|can|may) i (proceed|continue|go ahead|start|implement|apply|move on|go with|begin)\b/),
    P("want me to", /\b(want|would you like) me to\b/),
    P("please choose", /\bplease (choose|confirm|approve|select|decide)\b|\blet me know (which|whether|if you (want|prefer|would|approve))\b/),
    P("ok to proceed", /\b(ok|okay|good|fine) to (proceed|go ahead|continue)\b/),
    P("awaiting answer", /\b(awaiting|waiting for) your (answer|confirmation|approval|decision|go-?ahead|input|feedback)\b/, 5),
  ],
  negative: [
    P("cierre de cortesía", /\balgo mas\b|\balguna (otra )?(duda|consulta|pregunta)\b|\bcualquier (duda|consulta)\b|\banything else\b|\bany (other |further )?questions\b|\bfeel free to\b|\blet me know if you (have|need|run into)\b|\bavisame si (tenes|necesitas|surge|encontras)\b|\bsi (tenes|necesitas) algo\b/, 6),
    P("pregunta retórica", /\?\s*(porque|because|la respuesta|the answer|es que|ya que|simplemente|basically)\b/, 4),
    P("pregunta por una razón, no por una decisión", /\bwhy (do|would|did|are|is) you\b|\bpor que (prefer|quer|elegi|usas|usaste)/, 4),
  ],
};

export interface Detection {
  score: number;
  /** The signals that matched, in words: what the screen shows as the reason. */
  tags: string[];
  /** The closing region as plain text (what is shown to the person). */
  closing: string;
  alternatives: string[];
}

const norm = (s: string): string => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const LOG_LINE = /^\s*(\d{4}-\d{2}-\d{2}[T ]|\[(ERROR|WARN|INFO|DEBUG)\]|(ERROR|WARN|INFO|DEBUG)\b[: ]|at [\w$.]+\(|Caused by:|Traceback|\$ |>>> )/;
const LIST_ITEM = /^\s*([-*•]|\d+[.)]|[A-Za-z][.)])\s/;

/** The prose of a message: code, quotes, tables, logs and tags removed. */
export function proseOf(text: string): string {
  let t = text.replace(/\r/g, "").replace(/(```|~~~)[\s\S]*?(\1|$)/g, "\n");
  t = t.replace(/`[^`\n]*`/g, " ");
  // A question quoted between quotation marks is being mentioned, not asked.
  t = t.replace(/["“«‘][^"”»’\n]*[?¿][^"”»’\n]*["”»’]/g, " ");
  const keep: string[] = [];
  for (const line of t.split("\n")) {
    if (/^\s*>/.test(line)) continue; // quoted
    if (/^\s*\|/.test(line)) continue; // table row
    if (LOG_LINE.test(line)) continue;
    if (/^\s*<\/?[a-zA-Z][^>]*>\s*$/.test(line)) continue; // a tag on its own line
    if ((/^\t/.test(line) || /^ {4,}/.test(line)) && !LIST_ITEM.test(line)) continue; // indented code
    keep.push(line.replace(/\*\*|__/g, ""));
  }
  return keep.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const ALT = /^\s*(?:[-*•]\s*)?(?:(?:opci[oó]n|option|alternativa|alternative)\s*)?\(?([A-Da-d][0-9]?|[1-5])[.):\-–—]\s+(.{2,})$/i;

/** Alternatives enumerated as A) / B. / 1) …, from the last prose lines. At least two, or none. */
export function alternativesOf(prose: string, lines = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of prose.split("\n").slice(-lines)) {
    const m = ALT.exec(l);
    if (m && !seen.has(m[1].toUpperCase())) {
      seen.add(m[1].toUpperCase());
      out.push(clip(`${m[1]}) ${m[2].trim()}`, 140));
    }
  }
  return out.length >= 2 ? out.slice(0, 6) : [];
}

function detectClosing(text: string, over: Partial<QuestionConfig> = {}): Detection | null {
  const cfg = { ...DEFAULT_QUESTION_CONFIG, ...over };
  const prose = proseOf(text);
  if (!prose) return null;
  const paragraphs = prose.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let closing = paragraphs.slice(-cfg.closingParagraphs).join("\n\n");
  if (closing.length > cfg.closingChars) closing = closing.slice(-cfg.closingChars);
  const n = norm(closing);
  const tags: string[] = [];
  let score = 0;
  const q = n.lastIndexOf("?");
  if (q >= 0) {
    score += 2;
    tags.push(tr("cierra con una pregunta"));
    if (n.length - q - 1 > cfg.maxAfterQuestionChars) {
      score -= 4;
      tags.push(tr("siguió escribiendo después de preguntar"));
    }
    // A sentence-final question mark is followed by a new sentence; one followed by a lower-case word is inside the sentence (a title, a mention).
    if (/^[ \t]+[a-záéíóúñ]/.test(closing.slice(closing.lastIndexOf("?") + 1))) {
      score -= 4;
      tags.push(tr("el signo de pregunta no cierra la oración"));
    }
  }
  let positive = 0;
  let positives = 0;
  for (const s of cfg.positive) if (s.re.test(n)) { positive += s.weight; positives += 1; tags.push(tr(s.tag)); }
  score += Math.min(positive, 6);
  for (const s of cfg.negative) if (s.re.test(n)) { score -= s.weight; tags.push(tr(s.tag)); }
  const alternatives = alternativesOf(prose, cfg.alternativeLines);
  if (alternatives.length > 0 && positives > 0) {
    score += 2;
    tags.push(tr("alternativas enumeradas"));
  }
  // A decision needs a phrase that asks for one: a question mark and a list are not enough on their own.
  if (positives === 0 || score < cfg.threshold) return null;
  return { score, tags, closing, alternatives: alternatives.length > 0 ? alternatives : [] };
}

// A message that lists numbered decisions ("D0.1: ¿Aceptás …?", "Pregunta 2: …?") asks them wherever the list sits: the plan that follows
// them usually ends the message, so the closing alone would miss them. Only labelled lines that contain a question count.
const DECISION_LINE = /^\s*(?:[-*•]\s*)?(?:(?:decisi[oó]n|pregunta|decision|question)\s*#?\d+(?:\.\d+)*|[DQP]\d+(?:\.\d+)*)\s*[:.)\-–—]\s+(.{12,})$/i;

function detectDecisionList(text: string, cfg: QuestionConfig): Detection | null {
  const lines = proseOf(text).split("\n").filter((l) => { const m = DECISION_LINE.exec(l); return !!m && /[?¿]/.test(m[1]); }).map((l) => l.trim());
  if (lines.length === 0) return null;
  return { score: cfg.threshold, tags: [lines.length === 1 ? tr("lista de decisiones numeradas (1 pregunta)") : tr("lista de decisiones numeradas ({n} preguntas)", { n: lines.length })], closing: lines.join("\n"), alternatives: [] };
}

// An introduced list: "siguen abiertas estas decisiones tuyas:" followed by 1. … 2. … items, where at least one item asks something.
// The introduction has to talk about decisions / questions / open items, so a plain numbered plan never matches.
const LIST_INTRO = /\b(decision(es)?|pregunta(s)?|definicion(es)?|abiert[ao]s?|pendientes?|tuyas?|necesito (que|saber)|open (decisions|questions)|need (your|from you))\b[^\n]*:\s*$/;
const NUM_ITEM = /^\s*(?:\d+[.)]|[-*•])\s+(.{8,})$/;

function detectIntroducedList(text: string, cfg: QuestionConfig): Detection | null {
  const lines = proseOf(text).split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!LIST_INTRO.test(norm(lines[i]))) continue;
    const items: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const m = NUM_ITEM.exec(lines[j]);
      if (m) items.push(lines[j].trim());
      else if (items.length > 0 && lines[j].trim() === "") break;
      else if (items.length > 0 && /^\s+\S/.test(lines[j])) items[items.length - 1] += " " + lines[j].trim(); // wrapped item
      else if (items.length > 0 || lines[j].trim() !== "") break;
    }
    if (items.length >= 2 && items.some((x) => /[?¿]/.test(x))) {
      return { score: cfg.threshold, tags: [tr("lista de {n} decisiones abiertas", { n: items.length })], closing: [lines[i].trim(), ...items].join("\n"), alternatives: [] };
    }
  }
  return null;
}

export function detectQuestion(text: string, over: Partial<QuestionConfig> = {}): Detection | null {
  const cfg = { ...DEFAULT_QUESTION_CONFIG, ...over };
  return detectClosing(text, over) ?? detectDecisionList(text, cfg) ?? detectIntroducedList(text, cfg);
}
