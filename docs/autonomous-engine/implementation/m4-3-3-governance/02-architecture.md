# Arquitectura y estados

```mermaid
flowchart TD
  L[WorkflowLoop] --> G[govern.ts: incrementos, consultas, bloqueos]
  L --> R[roster.ts: contratos y preflight]
  L --> T[trace.ts: trazabilidad y métricas]
  L --> E[evidence.ts] --> FS[(archivos sellados)]
  E --> DB[(ai_evidence: cadena)]
  L --> RM[resources.ts] --> DB
  L --> X[AgentExecutor] --> P[proveedor simulado]
  L --> C[ExecutionController: única autoridad de estados]
  B[benchmark-governance] --> S[scoring.ts]
```

No se agregaron estados. Correspondencia con la lista pedida:

| Pedido | En el motor |
|---|---|
| CREATED, READY, TESTING, REVIEWING, COMPLETED, PAUSED, BLOCKED, FAILED, CANCELLED | igual |
| PREFLIGHT | antes de crear la ejecución (`PREFLIGHT_FAILED`) |
| REQUIREMENTS_ANALYSIS, ARCHITECTURE, PLANNING | PLANNING (roles analyst, architect, planner) |
| IMPLEMENTING, INTEGRATING | RUNNING |
| SECURITY_REVIEW | consulta de mate-security en REVIEWING; alto o crítico crea un hallazgo |
| INDEPENDENT_QA | QA (y `increment_qa` en RUNNING/REVIEWING) |
| CORRECTION_REQUIRED, REVALIDATING | FIXING, TESTING |
| VERIFIED | VALIDATING |

```mermaid
stateDiagram-v2
  [*] --> CREATED --> PLANNING --> READY --> RUNNING --> TESTING
  TESTING --> RUNNING: quedan tareas (review y QA de la tarea)
  TESTING --> FIXING
  TESTING --> REVIEWING
  REVIEWING --> FIXING: rechazo (incluye sendBack de un incremento)
  REVIEWING --> QA --> VALIDATING --> COMPLETED
  QA --> FIXING
  FIXING --> TESTING
```

Candidato de una tarea: hash de sus archivos, los de sus dependencias, los que ninguna tarea declara y el texto de sus
criterios. Si cambia, la aprobación deja de valer.
