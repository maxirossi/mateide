// Redaction for the little content Mate persists about a decision (the question as the agent asked it). The organisation's rule is that
// credentials and personal data are never stored, so what looks like one is replaced before it reaches disk. This is a heuristic
// safety net, not a guarantee: the source of truth is still the transcript. The person's own DRAFT is not altered (it is theirs); the
// editor only warns when it looks sensitive.

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[clave privada omitida]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[token omitido]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[token omitido]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[token omitido]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[token omitido]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[credencial omitida]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [token omitido]"],
  [/\b((?:password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret)\s*[:=]\s*)(?:"[^"\n]{3,}"|'[^'\n]{3,}'|[^\s"',;]{3,})/gi, "$1[omitido]"],
  [/\b\d{22}\b/g, "[dato bancario omitido]"],
  [/\b\d{2}-\d{8}-\d\b/g, "[dato personal omitido]"],
  [/\b(?:\d[ -]?){15}\d\b/g, "[dato de tarjeta omitido]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}

/** True when the text contains something `redact` would change. Used to warn about a draft, never to block it. */
export const looksSensitive = (text: string): boolean => redact(text) !== text;
