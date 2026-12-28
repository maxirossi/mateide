// The requirement contract: what the person asked for, fixed before development starts. It is derived from the prompt
// by code, so no agent can drop, reword or weaken a requirement.
import { documentedCommands, isRuntimeData } from "./gates.ts";
import { sha256 } from "./workspace.ts";

export type RequirementCategory = "behaviour" | "error_handling" | "cli" | "documentation" | "usage_docs" | "constraint" | "artifact" | "command" | "feature";
export type ValidationStrategy = "http_test" | "unit_test" | "cli_execution" | "static_analysis" | "documentation" | "file";
export type RequirementStatus = "pending" | "passed" | "failed" | "unresolved";

export interface Requirement {
  id: string;
  description: string;
  category: RequirementCategory;
  priority: "mandatory";
  expectedArtifacts: string[];
  validationStrategy: ValidationStrategy;
  acceptanceCriteria: string[];
  /** The sentence of the prompt it comes from. */
  source: string;
}

export interface RequirementState extends Requirement {
  status: RequirementStatus;
  validationEvidence: string | null;
}

export interface RequirementContract {
  prompt: string;
  promptSha: string;
  requirements: Requirement[];
}

const STRATEGY: Record<RequirementCategory, ValidationStrategy> = {
  behaviour: "unit_test", error_handling: "unit_test", cli: "cli_execution", documentation: "documentation", usage_docs: "documentation", constraint: "static_analysis", artifact: "file", command: "cli_execution", feature: "http_test",
};

const README = /\breadme\b|\bdocumentation\b|\bdocument (how|the)\b|documentaci[oó]n|\binstrucciones\b/i;
const HOW_TO = /how to (run|execute|use)|c[oó]mo (ejecutar|correr|usar)/i;
const CLI = /command[- ]?line|\bcli\b|\bterminal\b|\bconsole\b|entry[- ]?point|l[ií]nea de comandos|punto de entrada|\bconsola\b/i;
const STDLIB = /standard library|no third[- ]party|(librer[ií]a|biblioteca) est[aá]ndar/i;
const ERRORS = /\b(handle[sd]?|gracefully|invalid|errors?|by zero|manejar|manej[aá]|inv[aá]lid[oa]s?|errores)\b/i;
const FILE = /\b[\w-]+\.(?:py|md|txt|json)\b/g;
const LIST = /^(implement|support|implementa[r]?|implement[aá]|soportar?)\s+(.+?)[.!]?$/i;

export const sentences = (prompt: string): string[] =>
  prompt.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim().replace(/^[-*]\s+/, "")).filter((s) => /\p{L}{2}/u.test(s));

/** "Implement addition, subtraction and division." asks for three things, each with its own evidence. */
function listItems(sentence: string): string[] | null {
  const match = LIST.exec(sentence);
  if (!match) return null;
  const items = match[2].split(/\s*,\s*(?:and |y )?|\s+and\s+|\s+y\s+/).filter(Boolean);
  return items.length > 1 && items.every((i) => i.split(/\s+/).length <= 2) ? items.map((i) => `${match[1]} ${i}.`) : null;
}

const HEADING = /^(FEATURE \d+\s*[—–-]\s*.+|[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ ]{6,})$/;

/** A long specification with headings is one requirement per section, keeping every line as a criterion. */
function sectionContract(prompt: string): Requirement[] | null {
  const sections: { title: string; lines: string[] }[] = [{ title: "APPLICATION", lines: [] }];
  for (const line of sentences(prompt)) {
    if (HEADING.test(line)) sections.push({ title: line, lines: [line] });
    else sections.at(-1)!.lines.push(line);
  }
  if (sections.length < 4) return null;
  return sections.filter((s) => s.lines.length).map((s, i) => ({
    id: `REQ-${String(i + 1).padStart(3, "0")}`, description: s.title, category: "feature" as const, priority: "mandatory" as const,
    expectedArtifacts: [], validationStrategy: "http_test" as const, acceptanceCriteria: s.lines, source: s.lines[0],
  }));
}

export function buildContract(prompt: string): RequirementContract {
  const sections = sectionContract(prompt);
  if (sections) return { prompt, promptSha: sha256(prompt), requirements: sections };
  const requirements: Requirement[] = [];
  const add = (category: RequirementCategory, description: string, source: string, expectedArtifacts: string[] = []) => {
    // One CLI, one README and one library constraint, however many sentences mention them.
    const single = category === "cli" || category === "documentation" || category === "usage_docs" || category === "constraint";
    const same = requirements.find((r) => r.category === category && (single || r.description === description));
    if (same) {
      same.expectedArtifacts = [...new Set([...same.expectedArtifacts, ...expectedArtifacts])];
      if (!same.acceptanceCriteria.includes(source)) same.acceptanceCriteria.push(source);
      return;
    }
    requirements.push({ id: `REQ-${String(requirements.length + 1).padStart(3, "0")}`, description, category, priority: "mandatory", expectedArtifacts, validationStrategy: STRATEGY[category], acceptanceCriteria: [source], source });
  };
  for (const sentence of sentences(prompt)) {
    const files = [...new Set(sentence.match(FILE) ?? [])].filter((f) => !/^test_/.test(f) && !isRuntimeData(f, prompt));
    if (README.test(sentence)) {
      add("documentation", "Provide a project-specific README.", sentence, ["README.md"]);
      if (HOW_TO.test(sentence)) add("usage_docs", "Document how to execute the application.", sentence, ["README.md"]);
      continue;
    }
    for (const file of files) add("artifact", `Provide the file ${file}.`, sentence, [file]);
    let covered = files.length > 0;
    // A command the person wrote as code is a requirement of its own: it has to run.
    for (const command of documentedCommands(sentence)) {
      add("command", sentence.slice(0, 300), sentence, [command.file]);
      covered = true;
    }
    if (CLI.test(sentence)) {
      add("cli", "Provide a working command-line interface with an executable entry point.", sentence, files.filter((f) => f.endsWith(".py")));
      covered = true;
    }
    if (STDLIB.test(sentence)) {
      add("constraint", "Use only the Python standard library.", sentence);
      covered = true;
    }
    const items = listItems(sentence);
    if (items) for (const item of items) add("behaviour", item, sentence);
    else if (ERRORS.test(sentence)) add("error_handling", sentence.slice(0, 300), sentence);
    else if (!covered) add("behaviour", sentence.slice(0, 300), sentence);
  }
  // A prompt too terse to split is one requirement in itself.
  if (!requirements.length) add("behaviour", prompt.trim().slice(0, 300), prompt.trim());
  return { prompt, promptSha: sha256(prompt), requirements };
}

/** Sentences of the prompt that no requirement answers to. Must be empty before development starts. */
export function coverageGaps(contract: RequirementContract): string[] {
  const covered = new Set(contract.requirements.flatMap((r) => r.acceptanceCriteria));
  return sentences(contract.prompt).filter((s) => !covered.has(s));
}

/** Requirements proven by unit tests, in the order QA numbers them. */
export const testable = (contract: RequirementContract): Requirement[] => contract.requirements.filter((r) => r.validationStrategy === "unit_test");

/** An error requirement that names no exception accepts any deliberate handling, not one chosen by the test writer. */
export const gracefulOnly = (r: Requirement): boolean => r.category === "error_handling" && !/\b[A-Z]\w*(Error|Exception)\b/.test(r.description);
