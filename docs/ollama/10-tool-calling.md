# 10 · Tool calling y acciones sobre el proyecto

**[V]** verificado · **[P]** propuesta. Reglas de seguridad en [11](11-security.md).

## Qué existe

Ninguna herramienta está expuesta a un modelo por MateIDE. Hay funciones de la app que sirven de base.

| Herramienta | Base actual [V] | Falta | Riesgo |
|---|---|---|---|
| `list_directory` | `listRepoFiles` (`quickopen.ts`) | Filtrar por carpeta | Lectura |
| `read_file` | `readRepoFile` | Arreglar symlink (S1), rangos | Lectura |
| `search_files` | Lista de `listRepoFiles` | Matching en main | Lectura |
| `search_code` | No encontrada | `git grep` con exclusiones | Lectura |
| `get_project_structure` | `listRepoFiles` | Resumen acotado | Lectura |
| `git_status` | `repoStatus` (`status.ts`) | Adaptador | Lectura |
| `git_diff` | Diffs en `workspaces.ts` / GitHub | Diff local acotado, sin secretos | Lectura |
| `get_open_files` | Estado `pane` del renderer (`App.tsx:324`) | Que el renderer lo adjunte | Lectura |
| `get_selected_code` | No encontrada | Selección en el visor | Lectura |
| `write_file`, `edit_file`, `apply_patch` | No existe IPC de escritura | Todo | Escritura |
| `run_command`, `run_tests` | `terminal.ts` es para personas | Ejecutor sin shell, aislado | Ejecución |
| `send_message_to_agent` | No existe | Orquestador | Delegación |

## Registro central **[P]**

```ts
export interface AITool<A = unknown> {
  name: string; description: string;
  inputSchema: object;                        // JSON Schema
  risk: "read" | "write" | "execute" | "delegate";
  validate(raw: unknown): A;                  // throws with a message the model can read
  preview?(args: A, ctx: ToolContext): Promise<ToolPreview>;   // diff or command line
  run(args: A, ctx: ToolContext, signal: AbortSignal): Promise<ToolResult>;
}
export interface ToolContext { root: string; runId: string; agentId: string }  // root comes from main, never from the model
```

La validación es un validador chico propio por herramienta, siguiendo `decisions/schema.ts` y `diagrams/validate.ts`; no requiere dependencia.

## Controlador

```mermaid
flowchart TD
  C[tool call del modelo] --> V{válida}
  V -->|no| E[error al modelo, máx. 2 reintentos]
  V -->|sí| P{permiso del agente y rutas}
  P -->|no| D[denegada, se informa]
  P -->|sí| R{riesgo}
  R -->|read| X[ejecutar]
  R -->|write / execute| A[vista previa y aprobación]
  A -->|sí| X
  A -->|no| D
  X --> L[auditoría] --> M[resultado truncado al modelo]
```

| Control | Valor inicial |
|---|---|
| Permisos | Por herramienta y por agente; por defecto solo lectura |
| Workspace | Solo la raíz abierta o el worktree del agente |
| Aprobación | Siempre para escritura y comandos en la primera versión |
| Diff y rollback | Diff previo; copia del original y hash; "Deshacer" |
| Límites | 25 iteraciones, 60 s por tool, 32 KB de resultado, 10 min por run |
| Secretos | Módulo único de exclusión más `redact()` |
| Prompt injection | El contenido leído es dato; no cambia permisos; toda acción con efecto se aprueba |

Un comando aprobado puede hacer cualquier cosa que pueda el usuario. Sin sandbox del sistema operativo, la aprobación es la barrera real y la UI debe mostrar el comando completo.

## Modelos sin tools o con argumentos inválidos

- Sin capability `tools` (como `llama3`, **[V]**): solo chat. El selector no permite usarlo como agente con herramientas y explica por qué.
- Argumentos inválidos: devolver el error de validación; tras 2 intentos, detener el run como `failed`.
- Tool inexistente: igual.
- JSON de tool escrito como texto: **no se ejecuta**. Se muestra como texto y se avisa que el modelo no usa tool calling correctamente.
- No hay `tool_choice`: no se puede forzar una herramienta.
