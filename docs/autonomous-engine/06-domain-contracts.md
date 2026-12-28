# Contratos de dominio (PROPOSED)

```ts
type Revision = string; // sha256 de la lista ordenada "ruta\0sha256(contenido)", calculado por MateIDE
type Severity = "critical" | "high" | "medium" | "low" | "info";

interface Execution { id: string; workspace: string; requirement: string; state: State; reason?: string; resumeTo?: State; workflow: string; baseRevision: Revision; headRevision: Revision; budget: ExecutionBudget; createdAt: string; endedAt?: string }
interface ExecutionPlan { executionId: string; version: number; criteria: { id: string; text: string; verification: "test" | "command" | "review" | "human" }[]; tasks: Task[] }
interface Task { id: string; title: string; agentRole: string; criteria: string[]; files: string[]; status: TaskStatus; attempts: number }
interface TaskDependency { taskId: string; dependsOn: string }
interface AgentInvocation { id: string; executionId: string; taskId?: string; agent: string; kind: "plan" | "implement" | "review" | "fix" | "qa"; provider: string; model: string; sessionId?: string; inputRevision: Revision; outputRevision?: Revision; startedAt: string; endedAt?: string; outcome?: "completed" | "failed" | "cancelled" | "rate_limited" | "unknown"; usage?: TokenUsage }
interface AgentResult { invocationId: string; summary: string; filesChanged: string[]; claims: { criterion: string; evidence: string }[]; blockers: string[] } // claims no es evidencia
interface TestResult { id: string; revision: Revision; runner: "unittest" | "node"; command: string[]; exitCode: number | null; total: number; passed: number; failed: number; skipped: number; timedOut: boolean; outputRef: string; by: "engine" }
interface ReviewResult { invocationId: string; revision: Revision; verdicts: { criterion: string; met: boolean; quote: string; file: string }[]; findings: Finding[] }
interface QAResult { invocationId: string; revision: Revision; cases: { criterion: string; testRef: string; outcome: "passed" | "failed" | "not_run" }[] }
interface Finding { id: string; fingerprint: string; executionId: string; source: "test" | "review" | "qa" | "scan" | "agent" | "human"; severity: Severity; blocking: boolean; criterion?: string; file?: string; line?: number; message: string; foundAt: Revision; assignedTo?: string; status: "DETECTED" | "INVESTIGATING" | "CORRECTED" | "VERIFIED" | "UNRESOLVED" | "FALSE_POSITIVE" | "ACCEPTED" }
interface Artifact { id: string; revision: Revision; path: string; sha256: string; bytes: number; kind: "source" | "plan" | "report" | "log" }
interface QualityGate { id: string; revision: Revision; name: string; passed: boolean; evidence: string[]; evaluatedAt: string }
interface TokenUsage { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; turns: number | null; estimated: boolean }
interface ExecutionBudget { maxInvocations: number; maxTurnsPerInvocation: number; maxTokens: number; maxCorrections: number; maxMinutes: number }
interface ExecutionEvent { seq: number; id: string; executionId: string; type: string; at: string; actor: "engine" | "agent" | "human"; revision?: Revision; data: Record<string, unknown> }
```

## Validación
Con el validador propio (`autonomous/schema.ts` `check`), sin dependencias. Ejemplo para la revisión:

```ts
const reviewResult: Schema = { type: "object", required: ["verdicts", "findings"], properties: {
  verdicts: { type: "array", items: { type: "object", required: ["criterion", "met", "quote", "file"], properties: { criterion: { type: "string" }, met: { type: "boolean" }, quote: { type: "string" }, file: { type: "string" } } } },
  findings: { type: "array", items: { type: "object", required: ["severity", "message"], properties: { severity: { type: "string" }, message: { type: "string" }, file: { type: "string" } } } } } };
```
El mismo esquema va a `--json-schema` y se vuelve a comprobar al recibirlo. **Identidad, revisión y tiempos los pone el motor, nunca el agente.**

## Regla de revisión
Un resultado solo vale si `revision == headRevision`. Cualquier escritura invalida tests, revisión, QA y gates anteriores.
