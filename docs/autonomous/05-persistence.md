# Persistencia

`<userData>/autonomous/ai.sqlite` (`node:sqlite`, WAL, permisos 0600) y `<userData>/autonomous/runs/<runId>/qa/` con los tests. No toca `mateide.sqlite` ni datos de Claude.

| Tabla | Contenido |
|---|---|
| `ai_runs` | Ejecución, estado, parámetros, resumen |
| `ai_tasks` | Tareas, criterios, dependencias, hash de sus tests |
| `ai_task_attempts` | Intentos, hash del resultado, firma del error, evidencia |
| `ai_agent_profiles` | Copia del catálogo |
| `ai_messages` | Resúmenes; nunca razonamiento |
| `ai_tool_executions` | Herramienta, argumentos sin contenido (solo ruta, tamaño y hash), resultado |
| `ai_permissions`, `ai_permission_events` | Autorizaciones y auditoría |
| `ai_usage` | Una fila por petición al modelo (`request_id` único) |
| `ai_run_events` | Línea de tiempo |
| `ai_artifacts` | Archivos escritos y su hash |

Migraciones con `PRAGMA user_version` (versión 1), en transacción y con copia `.pre-migration`. Una base de una versión más nueva no se abre. Fechas en UTC ISO 8601. Un índice único impide dos ejecuciones abiertas sobre la misma carpeta.

El requerimiento se guarda completo. No hay borrado de historial desde la UI.

## Tokens

`ai_usage` guarda lo reportado (`input_tokens`, `output_tokens`, duraciones, tiempo al primer token) y, aparte, la estimación. Lo no reportado queda `NULL` y en los totales se usa la estimación, informada como tal. Las peticiones canceladas o fallidas se registran.
