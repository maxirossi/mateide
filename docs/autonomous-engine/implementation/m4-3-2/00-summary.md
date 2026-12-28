# M4.3.2 — Unified Agent Executor

Base `7aa3bb6`, acumulado con M4.1 a M4.3.1. Sin commits, sin inferencias y sin tocar la base real.

| Estado | Qué |
|---|---|
| IMPLEMENTED | executor, contexto, adaptadores Claude/Ollama/Fake, eventos, retención y purga, contrato de validación, idempotencia, migración 9 |
| TESTED | `scripts/test-executor.mjs` (34, con el executor real y proveedores simulados), suite completa, typecheck, build |
| INTEGRATED | el executor une controller, ledger, procedencia, decisiones, intervenciones, permisos, presupuesto, térmica y billing. **La app no lo usa** |
| PENDING | el bucle que lo invoque (M4.3.3), UI, prueba con proveedores reales |

## Defectos de hitos anteriores, corregidos aquí
1. **No se podía invocar sobre una tarea del plan:** `ai_invocations.task_id` referencia las tareas del motor viejo y
   `t1` rompía la integridad. Ahora va en `plan_task_id`. Ningún test anterior lo ejercitaba.
2. **Una migración interrumpida podía pisar el respaldo original** al reabrir.
3. **La redacción sobre el JSON entero podía corromper la evidencia de review/QA** al releerla.
