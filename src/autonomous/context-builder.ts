// What one agent gets to read for one invocation. Mandatory sections go in whole or the invocation does not happen;
// optional ones go in whole or are listed as left out. No history of the run is sent along.
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { looksSensitive } from "../decisions/redact.ts";
import { capabilityBrief, type SandboxCapabilities } from "./capabilities.ts";
import { estimateTokens } from "./context.ts";
import type { ExecutionController, PlanTask } from "./execution.ts";
import { sha256 } from "./content.ts";
import type { Finding } from "./findings.ts";
import { PRODUCT, type Revision } from "./revision.ts";

export type AgentRole = "analyst" | "planner" | "architect" | "test_author" | "developer" | "validator" | "diagnostician" | "debugger" | "reviewer" | "qa"
  | "specialist" | "increment_review" | "increment_qa";
export const WRITERS: readonly AgentRole[] = ["developer", "debugger"];

/** What is asked of each role, whatever the catalog prompt of its agent says. */
const TASK_OF: Record<AgentRole, string> = {
  analyst: "list the requirements: EXPLICIT ones with the exact words of the request as quote, then what you infer or assume. Ask a blocking question when the request cannot be built as written.",
  architect: "describe the architecture briefly and state each technical decision.",
  planner: "give the plan: acceptance criteria, tasks with their dependencies and files, and test suites.",
  test_author: "write the protected tests, from the requirement and the criteria, not from any implementation.",
  developer: "do the current task by writing its files.",
  validator: "say why the test fails: whether the code or the expectation is wrong. You change nothing.",
  diagnostician: "find the cause of the failure and give concrete corrective instructions. You change nothing.",
  debugger: "an earlier correction did not work. Fix the problem in a different way.",
  reviewer: "judge each criterion on the code, and each open finding.",
  qa: "match each criterion with the test results that prove it.",
  specialist: "contribute only your own responsibility. Refer to existing criteria, tasks or files. You change nothing and approve nothing.",
  increment_review: "judge this task only, on its code: one verdict for each of its criteria, with evidence. List conditions still to be met, and which earlier ones are met.",
  increment_qa: "judge the behaviour of this task only, against the original criteria: one verdict for each, citing the passing tests that prove it.",
};

export interface ContextInput {
  /** What the engine adds for this step: a corrective task, the source of a test, an earlier rejection. */
  brief?: { name: string; text: string }[];
  controller: ExecutionController;
  executionId: string;
  role: AgentRole;
  task: PlanTask | null;
  findings: Finding[];
  /** What this agent may change. */
  writable: string[];
  head: Revision;
  capabilities: SandboxCapabilities;
  system: string;
  /** Human instructions and decisions, appended later: their size is reserved here. */
  instructions: string;
  limitTokens: number;
  /** A provider with no file tools only knows what is pasted. */
  pasteFiles: boolean;
  external: boolean;
}
export interface Section { name: string; mandatory: boolean; included: boolean; tokens: number; reason?: string }
export type BuiltContext =
  | { ok: true; prompt: string; sections: Section[]; files: { path: string; sha256: string; included: boolean }[]; estimatedTokens: number }
  | { ok: false; code: "CONTEXT_TOO_LARGE" | "SENSITIVE_FILE"; detail: string; requiredTokens: number; limitTokens: number; sections: Section[] };

const MAX_FILE = 200_000;

/** A product file of the workspace, never through a link. */
function readFile(root: string, path: string): string | null {
  try {
    const full = join(root, path);
    if (!lstatSync(full).isFile() || !realpathSync(full).startsWith(realpathSync(root) + sep) || lstatSync(full).size > MAX_FILE) return null;
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
export const isSensitive = (path: string, content: string | null) => /(^|\/)\.env($|\.(?!example|sample|template))/.test(path) || (content !== null && looksSensitive(content));

export function buildContext(x: ContextInput): BuiltContext {
  const { controller: c, executionId: id, role, task } = x;
  const run = c.store.getRun(id)!;
  const plan = c.plan(id);
  const budget = c.evidence(id);
  const validation = c.validation(id);
  const criteria = (plan?.criteria ?? []).filter((k) => !task || role === "reviewer" || role === "qa" || task.criteria.includes(k.id));
  const results = c.results(id, x.head.revisionId);
  const parts: { name: string; mandatory: boolean; text: string }[] = [];
  const add = (name: string, text: string, mandatory = true) => text && parts.push({ name, mandatory, text });

  add("role", `Your role now: ${role}. ${TASK_OF[role]}`);
  add("requirement", `Requirement:\n${c.requirement(id)}`);
  for (const b of x.brief ?? []) add(b.name, b.text);
  add("acceptance", criteria.length ? `Acceptance criteria:\n${criteria.map((k) => `${k.id} (${k.verification}${k.mandatory ? ", mandatory" : ""}): ${k.text}`).join("\n")}` : "");
  add("validation", `Validation required: ${Object.entries(validation.levels).map(([l, v]) => `${l}=${v.need}`).join(", ")}. Smoke level: ${c.contract(id).smoke}.`);
  add("task", task ? `Current task ${task.id}: ${task.title}\nFiles you may work on: ${task.files.join(", ") || "none"}` : "");
  add("revision", `Current revision: ${x.head.revisionId}`);
  add("policy", [
    "Rules of the engine:",
    WRITERS.includes(role) ? `- Change only these files: ${x.writable.join(", ") || "none"}.` : "- Read only: change no file.",
    "- You cannot approve your own work or declare the execution finished.",
    "- Answer only with JSON of the requested shape. State decisions with a short justification, not your reasoning.",
  ].join("\n"));
  add("sandbox", capabilityBrief(x.capabilities, false));
  add("budget", `Budget left: ${Math.max(0, budget.budget.maxInvocations - budget.used.invocations)} invocations, ${Math.max(0, budget.budget.maxCorrections - budget.used.corrections)} corrections, ${Math.max(0, Math.floor(budget.budget.maxMinutes - budget.used.minutes))} active minutes.`);
  add("findings", x.findings.length ? `Open findings:\n${x.findings.map((f) => `${f.id} [${f.severity}]${f.file ? ` ${f.file}` : ""}: ${f.message}`).join("\n")}` : "");
  // QA can only refer to tests that ran, and by these names.
  add("tests", results.length && (role === "qa" || role === "increment_qa" || role === "increment_review" || role === "reviewer" || role === "debugger")
    ? `Test results of this revision:\n${results.map((r) => `${r.suiteId}: ${r.outcome}. ${Object.entries(r.cases).map(([k, o]) => `${r.suiteId}::${k} ${o}`).join("; ")}`).join("\n")}` : "");
  const dependencies = (plan?.tasks ?? []).filter((t) => task?.dependsOn.includes(t.id));
  add("dependencies", dependencies.length ? `Already done, which this task depends on:\n${dependencies.map((t) => `${t.id}: ${t.title} (${t.files.join(", ")})`).join("\n")}` : "", false);
  const product = x.head.entries.filter((e) => PRODUCT.includes(e.category) && e.type === "file").map((e) => e.path);
  add("references", product.length ? `Files of the project: ${product.join(", ")}` : "", false);

  const files: { path: string; sha256: string; included: boolean }[] = [];
  const sections: Section[] = [];
  const wanted = [...new Set([...(task?.files ?? []), ...x.findings.flatMap((f) => (f.file ? [f.file] : [])), ...(role === "reviewer" || role === "qa" ? (plan?.tasks ?? []).flatMap((t) => t.files) : [])])].filter((p) => product.includes(p));
  for (const path of wanted) {
    const content = readFile(run.workspacePath, path);
    if (content === null) sections.push({ name: `file ${path}`, mandatory: x.pasteFiles, included: false, tokens: 0, reason: "too large or unreadable" });
    else if (x.external && isSensitive(path, content)) sections.push({ name: `file ${path}`, mandatory: x.pasteFiles, included: false, tokens: 0, reason: "may hold a secret" });
    else if (x.pasteFiles) {
      parts.push({ name: `file ${path}`, mandatory: true, text: `File ${path}:\n\`\`\`\n${content}\n\`\`\`` });
      files.push({ path, sha256: sha256(content), included: true });
      continue;
    } else files.push({ path, sha256: sha256(content), included: false });
  }
  const missing = sections.filter((s) => s.mandatory);
  let used = estimateTokens(x.system) + estimateTokens(x.instructions);
  const required = used + parts.filter((p) => p.mandatory).reduce((n, p) => n + estimateTokens(p.text), 0);
  const report = () => [...sections, ...parts.map((p) => ({ name: p.name, mandatory: p.mandatory, included: false, tokens: estimateTokens(p.text) }))];
  if (missing.length) return { ok: false, code: "SENSITIVE_FILE", detail: missing.map((s) => `${s.name}: ${s.reason}`).join("; "), requiredTokens: required, limitTokens: x.limitTokens, sections: report() };
  if (required > x.limitTokens) return { ok: false, code: "CONTEXT_TOO_LARGE", detail: `The mandatory context needs about ${required} tokens and the limit is ${x.limitTokens}. Split the task or raise the limit; nothing was cut.`, requiredTokens: required, limitTokens: x.limitTokens, sections: report() };

  used = required;
  const text: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    // The same words twice add nothing: the first copy stays, so nothing mandatory is lost.
    if (seen.has(p.text)) {
      sections.push({ name: p.name, mandatory: p.mandatory, included: false, tokens: 0, reason: "duplicate" });
      continue;
    }
    seen.add(p.text);
    const tokens = estimateTokens(p.text);
    const included = p.mandatory || used + tokens <= x.limitTokens;
    if (included) {
      text.push(p.text);
      if (!p.mandatory) used += tokens;
    }
    sections.push({ name: p.name, mandatory: p.mandatory, included, tokens, ...(!included && { reason: "over the context limit" }) });
  }
  if (x.instructions) sections.push({ name: "instructions", mandatory: true, included: true, tokens: estimateTokens(x.instructions) });
  return { ok: true, prompt: text.join("\n\n"), sections, files, estimatedTokens: used };
}
