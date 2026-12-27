# Permisos

Por defecto todo está denegado. Antes de cada herramienta se evalúa la capacidad que necesita.

| Capacidad | Herramientas |
|---|---|
| `filesystem.read` | `read_file`, `edit_file` |
| `filesystem.list` | `list_directory`, `file_exists` |
| `filesystem.write` | `write_file`, `edit_file` |
| `filesystem.create_directory` | `create_directory`, `write_file` cuando falta la carpeta |
| `process.python` | `run_python` |
| `process.tests` | `run_tests` |

## Decisiones

| Opción | Efecto |
|---|---|
| Permitir una vez | Una operación; se consume de forma atómica |
| Permitir en esta ejecución | Hasta que la ejecución termina |
| Permitir en este workspace | Persiste para ese agente, capacidad y carpeta |
| Denegar esta vez | No se vuelve a preguntar en esa ejecución |
| Denegar siempre en este workspace | Persiste |

Una denegación gana sobre cualquier concesión. Los permisos son por agente: que el desarrollador pueda leer no habilita a QA. Se revocan desde **Autonomous Mode → Permisos**.

La auditoría (`ai_permission_events`) es una tabla aparte que nunca autoriza nada. El registro completo está en `ai_permissions`.

La verificación de sintaxis (parseo, sin ejecutar el código) y los controles de existencia de archivos los hace el motor y no piden permiso. Ejecutar código generado siempre lo pide.
