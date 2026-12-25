// A restricted reader of Python source, enough for migration scripts: statements with their indented blocks, and the
// expressions written in them (literals, names, attributes, calls). Nothing is executed; what it cannot read becomes `unknown`.

export interface PyTok { k: "name" | "str" | "num" | "punct"; v: string; line: number; indent: number; /** f-string */ f?: boolean }
export interface PyStmt { toks: PyTok[]; line: number; endLine: number; body: PyStmt[] }

export type PyNode =
  | { t: "str"; v: string; f?: boolean }
  | { t: "num"; v: string }
  | { t: "const"; v: "None" | "True" | "False" }
  | { t: "name"; id: string }
  | { t: "attr"; obj: PyNode; name: string }
  | { t: "call"; fn: PyNode; args: PyNode[]; kwargs: Record<string, PyNode>; line: number }
  | { t: "list"; items: PyNode[] }
  | { t: "star"; value: PyNode }
  | { t: "op"; op: string; left: PyNode; right: PyNode }
  | { t: "unknown" };

const OPS = ["**=", "//=", "->", "==", "!=", "<=", ">=", "+=", "-=", "*=", "/=", "**", "//", ":=", "<<", ">>"];
const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

/** Logical lines: newlines inside brackets or after a backslash do not end a statement. */
function logicalLines(src: string): PyTok[][] {
  const lines: PyTok[][] = [];
  let cur: PyTok[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let indent = 0;
  let depth = 0;
  const n = src.length;
  const push = (t: Omit<PyTok, "indent">) => {
    if (!cur.length) indent = t.line === line ? /^[ \t]*/.exec(src.slice(lineStart, lineStart + 200))![0].replace(/\t/g, "        ").length : 0;
    cur.push({ ...t, indent });
  };
  const flush = () => { if (cur.length) lines.push(cur); cur = []; };
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; lineStart = i; if (depth === 0) flush(); continue; }
    if (c === "\\" && (src[i + 1] === "\n" || src[i + 1] === "\r")) { i = src.indexOf("\n", i) + 1; line++; lineStart = i; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "#") { while (i < n && src[i] !== "\n") i++; continue; }
    const str = /^([rRbBuUfF]{0,2})("""|'''|"|')/.exec(src.slice(i, i + 5));
    if (str) {
      const [, prefix, quote] = str;
      const start = line;
      const raw = /r/i.test(prefix);
      let j = i + prefix.length + quote.length;
      let v = "";
      while (j < n && !src.startsWith(quote, j)) {
        if (src[j] === "\\" && j + 1 < n) {
          const next = src[j + 1];
          if (next === "\n") line++;
          v += raw ? `\\${next}` : next === "n" ? "\n" : next === "t" ? "\t" : next === "\n" ? "" : next;
          j += 2;
          continue;
        }
        if (src[j] === "\n") { line++; if (quote.length === 1) break; }
        v += src[j++];
      }
      push({ k: "str", v, line: start, ...(/f/i.test(prefix) ? { f: true } : {}) });
      i = j + quote.length;
      continue;
    }
    const word = /^[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*/.exec(src.slice(i, i + 200));
    if (word) { push({ k: "name", v: word[0], line }); i += word[0].length; continue; }
    const num = /^\d[\d_]*(\.\d+)?/.exec(src.slice(i, i + 50));
    if (num) { push({ k: "num", v: num[0].replace(/_/g, ""), line }); i += num[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i)) ?? c;
    if (OPEN.has(op)) depth++;
    if (CLOSE.has(op)) depth = Math.max(0, depth - 1);
    push({ k: "punct", v: op, line });
    i += op.length;
  }
  flush();
  return lines;
}

const BLOCK_WORDS = new Set(["def", "class", "if", "elif", "else", "for", "while", "with", "try", "except", "finally", "async"]);

/** Position of the `:` that closes a block header, or -1. */
function headerColon(toks: PyTok[]): number {
  if (!BLOCK_WORDS.has(toks[0].v)) return -1;
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    if (OPEN.has(toks[i].v) && toks[i].k === "punct") depth++;
    else if (CLOSE.has(toks[i].v) && toks[i].k === "punct") depth--;
    else if (depth === 0 && toks[i].k === "punct" && toks[i].v === ":") return i;
  }
  return -1;
}

export function parsePython(src: string): PyStmt[] {
  const root: PyStmt[] = [];
  const stack: { indent: number; body: PyStmt[] }[] = [{ indent: -1, body: root }];
  for (const toks of logicalLines(src)) {
    const indent = toks[0].indent;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const colon = headerColon(toks);
    const head = colon < 0 ? toks : toks.slice(0, colon);
    const stmt: PyStmt = { toks: head, line: toks[0].line, endLine: toks[toks.length - 1].line, body: [] };
    stack[stack.length - 1].body.push(stmt);
    if (colon < 0) continue;
    const rest = toks.slice(colon + 1);
    if (rest.length) stmt.body.push({ toks: rest, line: rest[0].line, endLine: stmt.endLine, body: [] });
    else stack.push({ indent, body: stmt.body });
  }
  // A block statement ends where its last child does.
  const close = (s: PyStmt): number => (s.endLine = Math.max(s.endLine, ...s.body.map(close)));
  root.forEach(close);
  return root;
}

const BINARY = new Set(["+", "-", "*", "/", "%", "|", "&", "==", "!=", "<", ">", "<=", ">=", "and", "or", "in", "is", "not", "if", "else", "for"]);

class Reader {
  i = 0;
  constructor(private t: PyTok[]) {}
  private isP(v: string) { const x = this.t[this.i]; return !!x && x.k === "punct" && x.v === v; }
  get eof() { return this.i >= this.t.length; }

  expr(): PyNode {
    let left = this.operand();
    for (;;) {
      const x = this.t[this.i];
      if (!x || x.k === "str" || x.k === "num" || !BINARY.has(x.v)) return left;
      this.i++;
      let op = x.v;
      if ((op === "not" && this.t[this.i]?.v === "in") || (op === "is" && this.t[this.i]?.v === "not")) op += ` ${this.t[this.i++].v}`;
      left = { t: "op", op, left, right: this.operand() };
    }
  }

  private items(close: string): { args: PyNode[]; kwargs: Record<string, PyNode>; comma: boolean } {
    const args: PyNode[] = [];
    const kwargs: Record<string, PyNode> = {};
    let comma = false;
    while (!this.eof && !this.isP(close)) {
      const before = this.i;
      const x = this.t[this.i];
      if (x.k === "name" && this.t[this.i + 1]?.v === "=") { this.i += 2; kwargs[x.v] = this.expr(); }
      else if (this.isP("*") || this.isP("**")) { this.i++; args.push({ t: "star", value: this.expr() }); }
      else {
        args.push(this.expr());
        if (this.isP(":")) { this.i++; this.expr(); }
      }
      if (this.isP(",")) { this.i++; comma = true; }
      if (this.i === before) this.i++;
    }
    this.i++;
    return { args, kwargs, comma };
  }

  private operand(): PyNode {
    const x = this.t[this.i++];
    if (!x) return { t: "unknown" };
    let node: PyNode;
    if (x.k === "str") {
      let v = x.v;
      let f = !!x.f;
      while (this.t[this.i]?.k === "str") { f ||= !!this.t[this.i].f; v += this.t[this.i++].v; } // adjacent literals are one string
      node = { t: "str", v, ...(f ? { f: true } : {}) };
    } else if (x.k === "num") node = { t: "num", v: x.v };
    else if (x.v === "None" || x.v === "True" || x.v === "False") node = { t: "const", v: x.v };
    else if (x.v === "not") return { t: "op", op: "not", left: { t: "unknown" }, right: this.operand() };
    else if (x.k === "name") node = { t: "name", id: x.v };
    else if (x.v === "(") {
      const { args, comma } = this.items(")");
      node = args.length === 1 && !comma ? args[0] : { t: "list", items: args };
    } else if (x.v === "[") node = { t: "list", items: this.items("]").args };
    else if (x.v === "{") node = { t: "list", items: this.items("}").args };
    else if (x.v === "-") node = this.operand();
    else node = { t: "unknown" };
    for (;;) {
      if (this.isP(".") && this.t[this.i + 1]?.k === "name") { node = { t: "attr", obj: node, name: this.t[this.i + 1].v }; this.i += 2; }
      else if (this.isP("(")) { const line = this.t[this.i].line; this.i++; const { args, kwargs } = this.items(")"); node = { t: "call", fn: node, args, kwargs, line }; }
      else if (this.isP("[")) { this.i++; this.items("]"); node = { t: "unknown" }; }
      else return node;
    }
  }
}

export const readExpr = (toks: PyTok[]): PyNode => new Reader(toks).expr();

/** `a.b.c` as text, or "" when it is not a plain dotted name. */
export function dotted(n: PyNode): string {
  if (n.t === "name") return n.id;
  if (n.t === "attr") { const base = dotted(n.obj); return base ? `${base}.${n.name}` : ""; }
  return "";
}
