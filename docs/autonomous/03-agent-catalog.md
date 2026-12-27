# Catálogo de agentes

Definido en `src/autonomous/agents.ts` y guardado como copia en `ai_agent_profiles`.

| ID | Nombre | Modelo | Herramientas |
|---|---|---|---|
| `mate-orchestrator` | Mate Orchestrator | ninguno (código) | `get_task_status`, `report_result` |
| `mate-planner` | Mate Planner | el de la ejecución | `report_result` |
| `mate-developer` | Mate Developer | el de la ejecución | `list_directory`, `read_file`, `write_file`, `edit_file`, `create_directory`, `file_exists`, `run_python`, `get_task_status`, `report_result` |
| `mate-qa` | Mate QA | el de la ejecución | `list_directory`, `read_file`, `file_exists`, `run_python`, `run_tests`, `report_result` |
| `mate-reviewer` | Mate Reviewer | el de la ejecución | `report_result` |

El revisor solo interviene cuando fallan los tests y su opinión no aprueba nada. Las 16 definiciones del catálogo de proyectos se describen en [09](09-projects.md).

Cada perfil tiene `id`, `displayName`, `description`, `role`, `systemPrompt`, `provider`, `model`, `allowedTools`, `contextWindow`, `maxIterations`, `tokenBudget`, `timeoutMs` y `enabled`.

El motor elige agentes por `role`. Agregar un agente con un rol existente es agregar una entrada y deshabilitar el anterior; un rol nuevo sí requiere un paso nuevo en el workflow.

En el flujo actual, al desarrollador se le pide únicamente `write_file`; las demás herramientas están disponibles y validadas. No hay editor de agentes.
