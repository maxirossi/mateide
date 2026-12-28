// What a requirement asks to be validated. The planner proposes, the person corrects, and the requirement's own words are
// read as a floor: the planner can ask for more, never silently for less. Reading words is a heuristic, so anything it
// cannot settle is UNKNOWN and left to the person instead of guessed.
import type { SandboxCapabilities, SmokeLevel, TestLevel } from "./capabilities.ts";

export const VALIDATION_LEVELS = ["UNIT", "INTEGRATION_IN_PROCESS", "INTEGRATION_HTTP", "E2E", "APPLICATION_START"] as const;
export type ValidationLevel = (typeof VALIDATION_LEVELS)[number];
export const NEEDS = ["REQUIRED", "OPTIONAL", "NOT_REQUIRED", "UNKNOWN"] as const;
export type Need = (typeof NEEDS)[number];
export type Needs = Partial<Record<ValidationLevel, Need>>;
export interface TextAnalysis { needs: Needs; evidence: Partial<Record<ValidationLevel, string[]>>; conflicts: { level: ValidationLevel; detail: string }[] }
export interface ValidationContract {
  levels: Record<ValidationLevel, { need: Need; source: "person" | "requirement" | "planner" | "none" }>;
  conflicts: { level: ValidationLevel; detail: string }[];
}

const MENTIONS: [ValidationLevel[], RegExp][] = [
  [["E2E"], /\be2e\b|end[- ]to[- ]end|de punta a punta|user journey/i],
  [["APPLICATION_START", "INTEGRATION_HTTP"], /servidor http( real)?|real http server|http server( real)?/i],
  [["APPLICATION_START"], /arranque real|arrancar? realmente|real start-?up|actually (start|boot)s?|(iniciar|levantar|arrancar) (un |el )?servidor|start(s|ing)? (a |an |the )?(real )?server|(debe|tiene que) (arrancar|levantar)/i],
  [["INTEGRATION_HTTP"], /\bsockets?\b|\bloopback\b|http real(es)?|real http|peticiones (http )?reales/i],
  [["UNIT"], /unit tests?|tests? unitarios?|pruebas? unitarias?/i],
  [["INTEGRATION_IN_PROCESS"], /integration tests?|(tests?|pruebas?) de integraci[oó]n/i],
];
const MUST = /no (puede|pueden|debe|deben) faltar|(cannot|can't|must not|do not|don't) (skip|omit)|no (se )?(puede |debe )?omitir|no es opcional|not optional|sin excepci[oó]n/i;
const HEDGE = /quiz[aá]s?|tal vez|a definir|evaluar si|maybe|perhaps|tbd|\?/i;
const OPTIONAL = /\bopcional(es)?\b|\boptional\b|deseable|nice to have|si es posible|if possible/i;
const NEGATION = /\b(no|sin|nunca|tampoco|ni|not|without|never|neither|don't|doesn't)\b/i;

export function analyzeRequirement(text: string): TextAnalysis {
  const found = new Map<ValidationLevel, Map<Need, string>>();
  let noSockets: string | null = null;
  // One clause at a time: "no hace falta E2E, pero debe iniciar un servidor" says two different things.
  for (const clause of text.split(/[.;\n]+|,|\bpero\b|\bbut\b|\baunque\b|\balthough\b/i).map((c) => c.trim()).filter(Boolean)) {
    const need: Need = MUST.test(clause) ? "REQUIRED" : OPTIONAL.test(clause) ? "OPTIONAL" : NEGATION.test(clause) ? "NOT_REQUIRED" : HEDGE.test(clause) ? "UNKNOWN" : "REQUIRED";
    if (need === "NOT_REQUIRED" && /\bsockets?\b/i.test(clause)) noSockets = clause;
    for (const [levels, pattern] of MENTIONS) {
      if (!pattern.test(clause)) continue;
      for (const level of levels) found.set(level, (found.get(level) ?? new Map<Need, string>()).set(need, clause));
      break; // "servidor HTTP real" is one mention, not also "HTTP real"
    }
  }
  const out: TextAnalysis = { needs: {}, evidence: {}, conflicts: [] };
  for (const [level, needs] of found) {
    out.evidence[level] = [...needs.values()];
    if (needs.has("REQUIRED") && needs.has("NOT_REQUIRED")) {
      out.needs[level] = "UNKNOWN";
      out.conflicts.push({ level, detail: `the requirement both asks for it and rules it out: "${needs.get("REQUIRED")}" / "${needs.get("NOT_REQUIRED")}"` });
    } else out.needs[level] = (["REQUIRED", "UNKNOWN", "OPTIONAL", "NOT_REQUIRED"] as const).find((n) => needs.has(n))!;
  }
  if (noSockets) {
    for (const level of ["INTEGRATION_HTTP", "E2E"] as const) {
      if (out.needs[level] !== "REQUIRED") continue;
      out.needs[level] = "UNKNOWN";
      out.conflicts.push({ level, detail: `it is asked for and sockets are ruled out: "${noSockets}"` });
    }
  }
  return out;
}

export function resolveContract(text: TextAnalysis, planner: Needs, person: Needs): ValidationContract {
  const conflicts: ValidationContract["conflicts"] = [];
  const levels = Object.fromEntries(VALIDATION_LEVELS.map((level) => {
    const said = text.needs[level];
    const proposed = planner[level];
    if (person[level]) return [level, { need: person[level], source: "person" }];
    const textConflict = text.conflicts.find((c) => c.level === level);
    if (textConflict) {
      conflicts.push(textConflict);
      return [level, { need: "UNKNOWN", source: "requirement" }];
    }
    if (said === "REQUIRED") {
      if (proposed && proposed !== "REQUIRED" && proposed !== "UNKNOWN") conflicts.push({ level, detail: `the requirement asks for it and the plan proposed ${proposed}` });
      return [level, { need: "REQUIRED", source: "requirement" }];
    }
    if (proposed === "REQUIRED" && said === "NOT_REQUIRED") {
      conflicts.push({ level, detail: "the plan requires what the requirement rules out" });
      return [level, { need: "UNKNOWN", source: "planner" }];
    }
    // A mention nobody could classify is not allowed to disappear.
    if (said === "UNKNOWN" && proposed !== "REQUIRED") {
      conflicts.push({ level, detail: "the requirement mentions it without saying whether it is needed" });
      return [level, { need: "UNKNOWN", source: "requirement" }];
    }
    if (proposed === "REQUIRED") return [level, { need: "REQUIRED", source: "planner" }];
    if (said) return [level, { need: said, source: "requirement" }];
    return [level, proposed ? { need: proposed, source: "planner" } : { need: "UNKNOWN", source: "none" }];
  })) as ValidationContract["levels"];
  return { levels, conflicts };
}

/** The smoke level the contract demands on its own, if any. */
export function smokeFor(c: ValidationContract): SmokeLevel | null {
  const required = (l: ValidationLevel) => c.levels[l].need === "REQUIRED";
  return required("E2E") ? "USER_JOURNEY" : required("INTEGRATION_HTTP") ? "HTTP_LOOPBACK" : required("APPLICATION_START") ? "APPLICATION_START" : null;
}

export function unsupportedRequirements(c: ValidationContract, capabilities: SandboxCapabilities): string[] {
  return VALIDATION_LEVELS.filter((l) => c.levels[l].need === "REQUIRED")
    .filter((l) => !(l === "APPLICATION_START" ? capabilities.smoke.APPLICATION_START : capabilities.levels[l as TestLevel]))
    .map((l) => `${l} is required and this sandbox cannot run it`);
}
