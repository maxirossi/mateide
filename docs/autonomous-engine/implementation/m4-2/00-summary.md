# M4.2 — Estados, gates y recuperación

Sin inferencias (agentes simulados, tests reales en el sandbox), sin commits.

| Pieza | Archivo |
|---|---|
| Capacidades del sandbox y niveles de test | `capabilities.ts` |
| Ejecución de suites con cuatro resultados | `testing.ts` |
| Diez gates, función pura | `gatePolicy.ts` |
| Máquina de estados, pausa, reanudación | `execution.ts` |
| Migración 6 | `store.ts` |

## Estado de integración
- **Conectado al motor actual:** planner, arquitecto y QA reciben las capacidades del sandbox en su prompt.
- **No conectado:** la máquina de estados, los gates y `UNSUPPORTED_ENVIRONMENT` todavía no gobiernan las ejecuciones que lanza la app. Lo hace el executor de M4.3. Hasta entonces el motor sigue con sus gates anteriores.

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> PLANNING
  PLANNING --> READY
  PLANNING --> BLOCKED: test obligatorio imposible
  READY --> RUNNING
  RUNNING --> TESTING
  TESTING --> RUNNING: quedan tareas
  TESTING --> FIXING
  TESTING --> BLOCKED: entorno
  TESTING --> REVIEWING
  REVIEWING --> FIXING
  REVIEWING --> QA
  QA --> VALIDATING
  VALIDATING --> FIXING
  VALIDATING --> BLOCKED
  VALIDATING --> COMPLETED: diez gates
  FIXING --> TESTING
```
Desde cualquier estado no final: `PAUSED`, `BLOCKED`, `FAILED`, `CANCELLED`.
