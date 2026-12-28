# Máquina de estados (PROPOSED)

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> PLANNING
  PLANNING --> READY: plan válido
  READY --> RUNNING
  RUNNING --> TESTING: entrega
  TESTING --> RUNNING: verde y quedan tareas
  TESTING --> FIXING: rojo
  TESTING --> REVIEWING: verde y sin tareas
  REVIEWING --> FIXING: hallazgo bloqueante
  REVIEWING --> QA: aprobada
  FIXING --> TESTING
  QA --> FIXING: falla
  QA --> VALIDATING: pasa
  VALIDATING --> COMPLETED: todos los gates
  VALIDATING --> FIXING: gate falla y queda presupuesto
  VALIDATING --> FAILED
  COMPLETED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

Transversales: desde cualquier estado activo a `PAUSED` (usuario, cuota, temperatura, cierre de la app), `BLOCKED` (permiso, billing, entorno, decisión humana), `FAILED` o `CANCELLED`. `PAUSED` y `BLOCKED` guardan `resumeTo` y `reason`.

| Desde → hacia | Condición (la evalúa el motor) | Evento |
|---|---|---|
| CREATED → PLANNING | requisito no vacío, preflight y billing OK | `execution.started` |
| PLANNING → READY | esquema válido, DAG sin ciclos, cada criterio con tarea | `plan.accepted` |
| RUNNING → TESTING | invocación terminada; revisión de código nueva | `task.delivered` |
| TESTING → REVIEWING | todas las tareas, tests > 0, 0 fallos en la revisión R | `tests.passed` |
| REVIEWING → QA | revisor ≠ autores, revisión R, sin bloqueantes | `review.approved` |
| QA → VALIDATING | QA sobre R | `qa.passed` |
| VALIDATING → COMPLETED | política de gates verdadera para R | `execution.completed` |

**El LLM no puede declarar COMPLETED**: ningún resultado de agente contiene una transición; solo aporta datos a la política de gates. `result.json` pasa a generarlo MateIDE.

**Persistencia**: cada transición es una transacción (estado + evento) antes de actuar. **Recuperación**: al abrir, todo estado activo pasa a `PAUSED(interrupted)`; lo de resultado desconocido se marca `unknown` y no se repite solo (ya es así en `store.recover`). **Errores**: clasificados en transitorio (reintento), de agente (corrección), de entorno (`BLOCKED`), de política (`BLOCKED`) e interno (`FAILED`).

**Migración desde `machine.ts`**: `created, planning, running, validating, completed, failed, blocked, cancelled` se conservan; `waiting_permission` → `BLOCKED(permission)`; `paused`, `interrupted`, `paused_usage_limit` → `PAUSED(reason)`. Nuevos: `READY, TESTING, REVIEWING, FIXING, QA`.
