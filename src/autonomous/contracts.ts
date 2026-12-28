// What an agent may declare. Everything official (ids, revisions, times, outcomes, approvals) is absent from these
// shapes on purpose, and a reply carrying any other field is rejected rather than trimmed.
import { check, type Parsed, type Schema } from "./schema.ts";

export interface AgentDeclared { summary: string; filesChanged: string[]; claims: { criterion: string; evidence: string }[]; blockers: string[] }
export interface ReviewDeclared {
  verdicts: { criterion: string; met: boolean; quote: string; file: string }[];
  /** One per earlier finding the review looked at. What is left out stays open. */
  findingVerdicts?: { findingId: string; verdict: "RESOLVED" | "STILL_PRESENT" | "INCONCLUSIVE"; evidence: string; file: string; line?: number }[];
  findings: { severity: "critical" | "high" | "medium" | "low" | "info"; message: string; file?: string; criterion?: string }[];
}
export interface QaDeclared { cases: { criterion: string; testRef: string; outcome: "passed" | "failed" | "not_run" }[] }

const str = (maxLength: number, minLength = 1): Schema => ({ type: "string", minLength, maxLength });
const list = (items: Schema, maxItems = 100): Schema => ({ type: "array", items, maxItems });
const object = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({ type: "object", properties, required: Object.keys(properties).filter((k) => !optional.includes(k)) });

export const agentSchema = object({ summary: str(2000), filesChanged: list(str(400)), claims: list(object({ criterion: str(40), evidence: str(500) })), blockers: list(str(500)) });
export const reviewSchema = object({
  verdicts: list(object({ criterion: str(40), met: { type: "boolean" }, quote: str(500, 0), file: str(400, 0) })),
  findings: list(object({ severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] }, message: str(1000), file: str(400, 0), criterion: str(40, 0) }, ["file", "criterion"])),
  findingVerdicts: list(object({ findingId: str(64), verdict: { type: "string", enum: ["RESOLVED", "STILL_PRESENT", "INCONCLUSIVE"] }, evidence: str(1000), file: str(400), line: { type: "integer" } }, ["line"])),
}, ["findingVerdicts"]);
export const qaSchema = object({ cases: list(object({ criterion: str(40), testRef: str(400), outcome: { type: "string", enum: ["passed", "failed", "not_run"] } })) });

/** The first property, at any depth, that the schema does not name. */
function extra(value: unknown, s: Schema, at = "$"): string | null {
  if (s.type === "array") {
    for (const [i, v] of (value as unknown[]).entries()) {
      const found = s.items && extra(v, s.items, `${at}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (s.type !== "object" || !s.properties) return null;
  for (const [k, v] of Object.entries(value as object)) {
    if (!Object.hasOwn(s.properties, k)) return `${at}.${k} is not something an agent may set`;
    const found = extra(v, s.properties[k], `${at}.${k}`);
    if (found) return found;
  }
  return null;
}

export function parseDeclared<T>(value: unknown, schema: Schema): Parsed<T> {
  let data = value;
  if (typeof value === "string") {
    try {
      data = JSON.parse(value);
    } catch {
      return { ok: false, error: "the response is not valid JSON" };
    }
  }
  const error = check(data, schema) ?? extra(data, schema);
  return error ? { ok: false, error } : { ok: true, value: data as T };
}
