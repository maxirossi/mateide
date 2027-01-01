// What an execution audit is made of, whoever ran the work. Sources fill it from records; renderers only read it.
// Anything a person or an auditor concluded arrives in Annotations and is shown as such.
import type { TokenBuckets } from "../shared.ts";

export type Confidence = "VERIFIED" | "INFERRED" | "UNKNOWN";
export type Phase = "planning" | "development" | "testing" | "documentation" | "review" | "correction" | "discarded";

export interface Invocation {
  id: string; agent: string; n: number; agentId: string | null; model: string | null; phase: Phase;
  /** The Agent or SendMessage call that started it. */
  trigger?: string | null;
  objective: string; instruction: string; report: string; systemPrompt: string | null; status: string;
  startedAt: number; endedAt: number | null; activeMs: number; tokens: TokenBuckets;
  tools: Record<string, number>; filesRead: string[]; filesWritten: string[]; testRuns: string[]; errors: number;
}
export interface Actor { id: string; kind: "mateide" | "coordinator" | "subagent" | "user" }
export interface Event { at: number; actor: string; type: string; summary: string; confidence: Confidence; phase?: Phase }
export interface ToolUse { at: number; by: string; invocation: string | null; tool: string; target: string; failed: boolean; output: string }
export interface Incident {
  id: string; category: string; severity: string; title: string; detectedBy: string; introducedBy: string; assignedTo: string;
  files: string[]; requirement: string; detectedAt: number | null; resolvedAt: number | null; rootCause: string; evidence: string;
  correction: string; previousAttempts: string; validation: string; status: "DETECTED" | "INVESTIGATING" | "CORRECTED" | "VERIFIED" | "UNRESOLVED" | "FALSE_POSITIVE";
  confidence: Confidence;
}
export interface Requirement {
  id: string; text: string; origin: string; assignedTo: string; files: string[]; tests: string[]; evidence: string;
  status: "IMPLEMENTED_AND_VERIFIED" | "IMPLEMENTED_NOT_VERIFIED" | "PARTIALLY_IMPLEMENTED" | "NOT_IMPLEMENTED" | "UNKNOWN"; confidence: Confidence;
}
export interface FileInfo { path: string; bytes: number; lines: number; language: string; origin: "created" | "preexisting"; authors: string[]; confidence: Confidence }
export interface Metric { name: string; value: string; formula: string; numerator: string; denominator: string; source: string }
export interface Finding { id: string; severity: "high" | "medium" | "low"; area: string; text: string; location: string; confidence: Confidence }
export interface Diff { path: string; before: string; after: string; patch: string; beforeSource: string }
export interface Qa { question: string; answer: string; confidence: Confidence }

export interface Annotations {
  author?: string;
  overview?: Record<string, string>;
  requirements?: Requirement[];
  /** Matched by id: fields given here replace the reconstructed ones; an unknown id is added. */
  incidents?: (Partial<Incident> & { id: string })[];
  findings?: Finding[];
  architecture?: string[];
  orchestrator?: { topic: string; text: string; confidence: Confidence }[];
  agents?: Record<string, string>;
  testing?: Qa[];
  lessons?: string[];
  recommendations?: string[];
  conclusions?: Qa[];
  /** Checks run after the experiment, on a copy. */
  posterior?: { check: string; result: string }[];
  metrics?: Metric[];
}

export interface AuditData {
  generatedAt: string;
  project: string; root: string; runId: string; provider: string; model: string | null; state: string;
  startedAt: number; endedAt: number; durationMs: number;
  prompts: { at: number; text: string }[];
  plan: string;
  agentsAvailable: string[]; agentsSelected: string[];
  invocations: Invocation[];
  coordinator: { tokens: TokenBuckets; tools: Record<string, number>; writes: string[]; messages: { at: number; text: string }[] };
  tokens: TokenBuckets;
  events: Event[];
  toolUses: ToolUse[];
  tests: { at: number; by: string; runner: string; total: number; passed: number }[];
  files: FileInfo[];
  incidents: Incident[];
  requirements: Requirement[];
  metrics: Metric[];
  diffs: Diff[];
  dependencies: string[];
  findings: Finding[];
  interventions: { at: number; text: string }[];
  screenshots: { name: string; at: number; by: string; base64: string; type: string }[];
  notes: Annotations;
  limits: string[];
}

export const sumTokens = (t: TokenBuckets) => t.input + t.output + t.cacheRead + t.cacheWrite;
