// Structured model output. The same JSON Schema is sent to Ollama (`format`) and checked again here: a model that
// ignores the grammar, or a provider without it, is rejected instead of trusted.
import { graphError } from "./machine.ts";

export interface Schema {
  type: "object" | "array" | "string" | "integer" | "boolean" | "number";
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: (string | number)[];
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
}

export function check(value: unknown, s: Schema, at = "$"): string | null {
  if (s.type === "string") {
    if (typeof value !== "string") return `${at} must be a string`;
    if (s.enum && !s.enum.includes(value)) return `${at} must be one of ${s.enum.join(", ")}`;
    if (s.minLength && value.trim().length < s.minLength) return `${at} is empty`;
    if (s.maxLength && value.length > s.maxLength) return `${at} is too long`;
    return null;
  }
  if (s.type === "boolean") return typeof value === "boolean" ? null : `${at} must be true or false`;
  if (s.type === "number") return typeof value === "number" && Number.isFinite(value) ? null : `${at} must be a number`;
  if (s.type === "integer") return Number.isInteger(value) ? null : `${at} must be an integer`;
  if (s.type === "array") {
    if (!Array.isArray(value)) return `${at} must be an array`;
    if (s.minItems && value.length < s.minItems) return `${at} needs at least ${s.minItems} item(s)`;
    if (s.maxItems && value.length > s.maxItems) return `${at} has more than ${s.maxItems} items`;
    for (let i = 0; s.items && i < value.length; i++) {
      const err = check(value[i], s.items, `${at}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${at} must be an object`;
  const obj = value as Record<string, unknown>;
  for (const k of s.required ?? []) if (!(k in obj)) return `${at}.${k} is missing`;
  for (const [k, sub] of Object.entries(s.properties ?? {})) {
    if (k in obj) {
      const err = check(obj[k], sub, `${at}.${k}`);
      if (err) return err;
    }
  }
  return null;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseJson<T>(text: string, schema: Schema): Parsed<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "the response is not valid JSON" };
  }
  const error = check(value, schema);
  return error ? { ok: false, error } : { ok: true, value: value as T };
}

const str = (maxLength: number, minLength = 1): Schema => ({ type: "string", minLength, maxLength });
const strList = (maxItems: number, maxLength = 300): Schema => ({ type: "array", maxItems, items: str(maxLength) });

export interface PlanTask { id: string; title: string; description: string; dependsOn: string[]; acceptanceCriteria: string[]; expectedFiles: string[] }
export interface Plan { projectName: string; summary: string; tasks: PlanTask[] }

export const planSchema = (maxTasks: number): Schema => ({
  type: "object",
  required: ["projectName", "summary", "tasks"],
  properties: {
    projectName: str(80),
    summary: str(400),
    tasks: {
      type: "array",
      minItems: 1,
      maxItems: maxTasks,
      items: {
        type: "object",
        required: ["id", "title", "description", "dependsOn", "acceptanceCriteria", "expectedFiles"],
        properties: {
          id: str(40),
          title: str(120),
          description: str(1000),
          dependsOn: strList(8, 40),
          acceptanceCriteria: { type: "array", minItems: 1, maxItems: 6, items: str(300) },
          expectedFiles: strList(10, 120),
        },
      },
    },
  },
});

export function parsePlan(text: string, maxTasks: number): Parsed<Plan> {
  const parsed = parseJson<Plan>(text, planSchema(maxTasks));
  if (!parsed.ok) return parsed;
  const graph = graphError(parsed.value.tasks);
  return graph ? { ok: false, error: graph } : parsed;
}

export interface Action { tool: string; arguments: Record<string, unknown> }
export interface DeveloperReply { status: string; summary: string; actions: Action[] }

/** `tool` is free text here and checked against the registry afterwards; the grammar sent to the model narrows it. */
export const developerSchema: Schema = {
  type: "object",
  required: ["status", "summary", "actions"],
  properties: {
    status: str(40),
    actions: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["tool", "arguments"], properties: { tool: str(40), arguments: { type: "object" } } } },
    summary: str(600, 0),
  },
};
export const developerFormat: Schema = {
  ...developerSchema,
  properties: {
    ...developerSchema.properties,
    status: { type: "string", enum: ["action_required"] },
    actions: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["tool", "arguments"],
        properties: { tool: { type: "string", enum: ["write_file"] }, arguments: { type: "object", required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } } },
      },
    },
  },
};

/** QA only says what to call and what must happen: the engine writes the assertion, so a test cannot be empty. */
export interface QaCase { criterion: number; call: string; expected: string; raises: string }
export interface QaTests { tests: QaCase[] }
const RAISES = ["", "ValueError", "TypeError", "ZeroDivisionError", "KeyError", "IndexError", "RuntimeError", "SystemExit", "Exception"];
export const qaTestsSchema: Schema = {
  type: "object",
  required: ["tests"],
  properties: {
    tests: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: { type: "object", required: ["criterion", "call", "expected", "raises"], properties: { criterion: { type: "integer" }, call: str(200), expected: str(200, 0), raises: { type: "string", enum: RAISES } } },
    },
  },
};

/** Sent to the model: one required case per criterion, so none can be left out. */
export function qaTestsFormat(criteria: number): Schema {
  const { criterion: _drop, ...properties } = qaTestsSchema.properties!.tests.items!.properties!;
  const keys = Array.from({ length: criteria }, (_, i) => `c${i + 1}`);
  return { type: "object", required: keys, properties: Object.fromEntries(keys.map((k) => [k, { type: "object", required: ["call", "expected", "raises"], properties }])) };
}

export function parseQaTests(text: string, criteria: number): Parsed<QaTests> {
  const parsed = parseJson<Record<string, Omit<QaCase, "criterion">>>(text, qaTestsFormat(criteria));
  if (!parsed.ok) return parsed;
  return { ok: true, value: { tests: Array.from({ length: criteria }, (_, i) => ({ criterion: i + 1, ...parsed.value[`c${i + 1}`] })) } };
}

export interface Diagnosis { cause: string; instructions: string; check: string; rootCauseFile?: string }
export const diagnosisSchema: Schema = { type: "object", required: ["cause", "instructions", "check"], properties: { cause: str(300), instructions: str(600), check: str(300, 0), rootCauseFile: str(120, 0) } };

export interface Review {
  approved: boolean;
  requirements: { id: string; status: string; reason: string; evidence: string }[];
  correctiveTasks: { requirementId: string; description: string }[];
}
export const reviewSchema: Schema = {
  type: "object",
  required: ["approved", "requirements", "correctiveTasks"],
  properties: {
    approved: { type: "boolean" },
    requirements: { type: "array", maxItems: 16, items: { type: "object", required: ["id", "status", "reason", "evidence"], properties: { id: str(20), status: { type: "string", enum: ["passed", "failed"] }, reason: str(300, 0), evidence: str(300, 0) } } },
    correctiveTasks: { type: "array", maxItems: 4, items: { type: "object", required: ["requirementId", "description"], properties: { requirementId: str(20), description: str(400) } } },
  },
};
