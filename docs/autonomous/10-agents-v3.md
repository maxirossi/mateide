# Catálogo de agentes v3

Los perfiles de `src/autonomous/agents-v3.ts` son los de MateIDE-Agents-v3, sin cambios. Un perfil participa en las
corridas solo si figura en `LINKS` (`src/autonomous/agents.ts`), que le da rol, herramientas y formato de respuesta.
El prompt enviado es el del catálogo seguido de las reglas del motor, que tienen prioridad.

Conectados (12): orchestrator (política en código, sin modelo), planner, developer, architect, database, backend,
frontend, documentation, validator, qa, debugger, reviewer.

Deshabilitados y sin herramientas (13): analyst, refinement, steward, integration, contract-auditor,
test-orchestrator, tester, e2e-tester, interaction-tester, pre-merge-gate, devops, observability, security.

Pendiente: fases del motor para los 13, los equipos sugeridos del catálogo, `escenarios.json` como tests y la
comparación v2/v3 con modelos reales. El catálogo de proyectos nuevos (`src/project/catalog.ts`) no cambió.

Volver a v2: los cuatro archivos previos están en `artifacts/agents-v2-backup.zip` (solo en esta máquina). Restaurar
pisa cualquier cambio posterior en esos archivos; después se borra `src/autonomous/agents-v3.ts`.
