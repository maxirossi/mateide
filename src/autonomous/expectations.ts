// Where an expected value comes from, and what a failure is. Pure functions: the engine decides with them, and no model
// opinion can override the levels above it.
//   1 the request · 2 frozen acceptance tests · 3 computable results · 4 sandbox evidence · 5 agent opinions
import type { Finding } from "./gates.ts";
import type { Schema } from "./schema.ts";
import type { QaCase } from "./schema.ts";

export const FAILURE_CLASSES = [
  "IMPLEMENTATION_ERROR", "SYNTAX_ERROR", "RUNTIME_ERROR", "VALIDATION_ERROR", "INVALID_TEST_EXPECTATION",
  "REQUIREMENT_MISINTERPRETATION", "MISSING_REQUIREMENT", "AGENT_HALLUCINATION", "TOOL_EXECUTION_ERROR", "ARCHITECTURE_ERROR",
  "ENVIRONMENT_ERROR", "CONTEXT_OVERFLOW", "INVALID_MODEL_RESPONSE", "NO_PROGRESS", "REGRESSION", "UNKNOWN",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** What can be told about a validation finding without asking anyone. */
export function classifyFinding(f: Finding): FailureClass {
  if (f.gate === 1) return "MISSING_REQUIREMENT";
  if (f.gate === 2) return "SYNTAX_ERROR";
  if (f.code === "stub" || f.code === "empty_entry_point" || f.code === "no_code" || f.code.startsWith("readme")) return "MISSING_REQUIREMENT";
  if (/Traceback|it crashed|does not start/.test(f.message)) return "RUNTIME_ERROR";
  if (/did not finish|timed out/.test(f.message)) return "TOOL_EXECUTION_ERROR";
  return "IMPLEMENTATION_ERROR";
}

/** Why a run stopped, in the same vocabulary. */
export function classifyStop(reason: string | null): FailureClass {
  if (reason === "no_progress" || reason === "blocked_no_progress" || reason === "retries_exhausted") return "NO_PROGRESS";
  if (reason === "invalid_model_responses") return "INVALID_MODEL_RESPONSE";
  if (reason === "isolation_unavailable" || reason === "environment_error") return "ENVIRONMENT_ERROR";
  if (reason === "context_overflow") return "CONTEXT_OVERFLOW";
  if (reason === "unresolved_expectation") return "VALIDATION_ERROR";
  if (reason === "review_rejected") return "VALIDATION_ERROR";
  return "UNKNOWN";
}

const OPERATIONS: { name: RegExp; said: RegExp; apply: (a: number, b: number) => number }[] = [
  { name: /^(add|sum|addition|sumar?|plus)(_?(two_?)?numbers?)?$/i, said: /\b(add|adds|adding|addition|sum|suma|sumar)\b|\d\s*\+\s*\d/i, apply: (a, b) => a + b },
  { name: /^(subtract|sub|subtraction|restar?|minus)(_?(two_?)?numbers?)?$/i, said: /\b(subtract\w*|resta\w*)\b|\d\s+-\s+\d/i, apply: (a, b) => a - b },
  { name: /^(multiply|mul|multiplication|multiplicar?|times)(_?(two_?)?numbers?)?$/i, said: /\b(multipl\w+)\b|\d\s*\*\s*\d/i, apply: (a, b) => a * b },
  { name: /^(divide|div|division|dividir)(_?(two_?)?numbers?)?$/i, said: /\b(divid\w+|divisi\w+)\b|\d\s*\/\s*\d/i, apply: (a, b) => a / b },
];
const NUMBER = "(-?\\d+(?:\\.\\d+)?)";

/** The result of an elementary operation, only when both the function name and the request say which one it is. */
export function computed(call: string, requirement: string): number | null {
  const m = new RegExp(`^(?:\\w+\\.)?(\\w+)\\(\\s*${NUMBER}\\s*,\\s*${NUMBER}\\s*\\)$`).exec(call.trim());
  if (!m || /\bfrom\b/i.test(requirement)) return null;
  const op = OPERATIONS.find((o) => o.name.test(m[1]) && o.said.test(requirement));
  const value = op ? op.apply(Number(m[2]), Number(m[3])) : NaN;
  return Number.isFinite(value) ? value : null;
}

const literalText = (v: string) => /^(["'])([\s\S]*)\1$/.exec(v.trim())?.[2] ?? null;
const tokens = (text: string) => text.match(/-?\d+(\.\d+)?/g) ?? [];

/** The request itself states this value for these inputs. */
export function statedIn(c: Pick<QaCase, "call" | "expected">, prompt: string): boolean {
  const text = literalText(c.expected);
  const args = c.call.slice(c.call.indexOf("(") + 1);
  if (text !== null) return text.length > 1 && (prompt.toLowerCase().includes(text.toLowerCase()) || args.includes(c.expected.trim()));
  const value = Number(c.expected);
  if (!Number.isFinite(value)) return false;
  const said = tokens(prompt).map(Number);
  const given = tokens(args).map(Number);
  return said.includes(value) && given.length > 0 && given.every((n) => said.includes(n));
}

export interface Assessment { verdict: "correct" | "wrong" | "unverified"; source: "computation" | "request" | "none"; value: string | null; reason: string }

export function assess(c: Pick<QaCase, "call" | "expected" | "raises">, requirement: string, prompt: string): Assessment {
  if (c.raises) {
    const named = prompt.includes(c.raises) || /error|invalid|exception|zero|fail|reject|graceful|inv[aá]lid|cero|excepci/i.test(requirement);
    return named ? { verdict: "correct", source: "request", value: null, reason: "the request asks for this to be refused" } : { verdict: "unverified", source: "none", value: null, reason: `nothing in the request asks for ${c.raises}` };
  }
  // The criterion may be a general one; the function name still has to match an operation the request names.
  const value = computed(c.call, requirement) ?? computed(c.call, prompt);
  if (value !== null) {
    const same = Number.isFinite(Number(c.expected)) && c.expected.trim() !== "" && Math.abs(Number(c.expected) - value) < 1e-9;
    return same ? { verdict: "correct", source: "computation", value: String(value), reason: `${c.call} is ${value}` }
      : { verdict: "wrong", source: "computation", value: String(value), reason: `${c.call} is ${value}, not ${c.expected}` };
  }
  if (statedIn(c, prompt)) return { verdict: "correct", source: "request", value: c.expected, reason: "the request states this value" };
  return { verdict: "unverified", source: "none", value: null, reason: `${c.expected} is not in the request and cannot be computed` };
}

/** "AssertionError: 4 != 5": what the program gave. Null when the failure is not a comparison. */
export const observedValue = (detail: string): string | null => /AssertionError: ([\s\S]*?) != /.exec(detail)?.[1].trim() ?? (/AssertionError: \w+ not raised/.test(detail) ? "no exception" : null);

/** A call whose value is already a yes/no of its own would pass without proving anything. */
export function ineffective(call: string): boolean {
  const code = call.replace(/(["'])(?:\\.|(?!\1).)*\1/g, "''");
  return /==|!=|\bor\s+True\b|^\s*(True|False|None)\s*$|^\s*(isinstance|callable|hasattr)\s*\(|\bis\s+not\s+None\b|^\s*bool\s*\(/.test(code);
}

/** Quoted texts a reviewer demands that the request never mentions. */
export const inventedTexts = (demand: string, prompt: string): string[] =>
  [...demand.matchAll(/(["'`])([^"'`\n]{3,60})\1/g)].map((m) => m[2]).filter((t) => !prompt.toLowerCase().includes(t.toLowerCase()) && !/[_()./]/.test(t));

export interface Verdict { classification: FailureClass; confidence: number; requirementId: string; evidence: string; recommendedAction: "REGENERATE_TEST" | "FIX_IMPLEMENTATION" | "KEEP" | "UNRESOLVED" }
export const verdictSchema: Schema = {
  type: "object",
  required: ["classification", "confidence", "requirementId", "evidence", "recommendedAction"],
  properties: {
    classification: { type: "string", enum: [...FAILURE_CLASSES] },
    confidence: { type: "number" },
    requirementId: { type: "string", maxLength: 20 },
    evidence: { type: "string", maxLength: 400 },
    recommendedAction: { type: "string", enum: ["REGENERATE_TEST", "FIX_IMPLEMENTATION", "KEEP", "UNRESOLVED"] },
  },
};
const DOUBT: FailureClass[] = ["INVALID_TEST_EXPECTATION", "REQUIREMENT_MISINTERPRETATION", "AGENT_HALLUCINATION", "VALIDATION_ERROR"];
const FAULT: FailureClass[] = ["IMPLEMENTATION_ERROR", "RUNTIME_ERROR", "MISSING_REQUIREMENT", "SYNTAX_ERROR", "REGRESSION"];

/** What the engine takes from the validator: it can get a test rewritten or a correction attempted, never an approval. */
export function ruling(v: Verdict | null): "test" | "code" | "unresolved" {
  if (!v || !(v.confidence >= 0.7 && v.confidence <= 1)) return "unresolved";
  if (DOUBT.includes(v.classification)) return "test";
  return FAULT.includes(v.classification) ? "code" : "unresolved";
}
