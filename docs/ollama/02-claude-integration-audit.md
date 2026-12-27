# 02 — Auditoría de la integración con Claude

Base auditada: `maxirossi/mateide`, rama `main`, commit `668f5d8` (`0.1.0-alpha.3`). Las rutas son relativas a la raíz del repositorio y los números de línea corresponden a ese commit.

**Convenciones.** *Verificado*: leído en el código. *Hipótesis*: no comprobado en ejecución. *Propuesta*: diseño sugerido, no existe hoy. No se leyeron transcripts reales de `~/.claude`: el formato se describe según lo que el código espera de él.

## 1. Resumen

MateIDE **no es un runtime de agentes**. No llama a ningún modelo ni ejecuta herramientas: usa la CLI `claude` y observa lo que esta escribe en disco.

| Mecanismo | ¿Se usa? | Evidencia |
|---|---|---|
| Claude Code CLI | Sí | `src/main/assistant.ts:21`, `src/renderer/Terminal.tsx:130` |
| PTY (`node-pty`) | Sí, para las sesiones interactivas | `src/main/terminal.ts:61-118` |
| Procesos hijos `claude -p` | Sí, para 3 funciones puntuales | `assistant.ts:161`, `diagrams/manager.ts:198`, `database/managerDb.ts:115` |
| Streaming JSON (`stream-json`) | Solo en el Asistente | `assistant.ts:161-209` |
| Archivos locales de sesión | Sí, es la fuente principal de datos | `src/main/transcript.ts`, `src/main/observe/`, `src/main/claude.ts`, `src/main/usage.ts` |
| Parsing de terminal | Solo heurísticas para restaurar pestañas | `Terminal.tsx:124`, `src/main/matchSessions.ts:22-57` |
| Claude Agent SDK | No | no figura en `package.json` |
| Anthropic API directa | No | sin dependencia ni llamadas |
| Hooks propios | No. Solo lee los del repo | `health.ts:92-104`, `catalog.ts:44-85` |
| MCP | No. MateIDE no configura ni expone servidores MCP | ningún `--mcp-config` en `src/` |

Consecuencia para Ollama: lo que Claude Code aporta como **runtime** (bucle de agente, herramientas, permisos, contexto, subagentes, transcripts) no existe en MateIDE. Con Ollama nativo habría que construirlo.

## 2. Capas

- **A. MateIDE**: UI, terminal, Git, GitHub, worktrees, notas, decisiones, notificaciones, diagramas y base de datos estáticos.
- **B. Claude Code (runtime)**: sesiones, herramientas, permisos, subagentes, skills, comandos, hooks, memoria, compactación, transcripts, registro de procesos.
- **C. Modelo**: razonamiento, texto, decisión de usar herramientas, `usage` por respuesta.
- **D. Externas**: `git`, `gh`, `npm`, notificaciones del SO, GitHub Releases.

```mermaid
flowchart LR
  UI[Renderer React] -- IPC window.mate --> MAIN[Main process]
  MAIN -- node-pty --> SH[Shell del usuario] --> CC[claude interactivo]
  MAIN -- spawn claude -p --> CC2[claude headless]
  CC --> FS[(~/.claude/projects/*.jsonl<br/>~/.claude/sessions/*.json)]
  CC2 --> FS
  FS -- lectura incremental --> OBS[observe / claude.ts / usage.ts / prompts.ts] --> UI
  CC --> API((Modelo))
  CC2 --> API
```

## 3. Funcionalidad por funcionalidad

### 3.1 Detección de la instalación (A)

- `resolveTool("claude")` recorre el `PATH` y carpetas habituales, incluida `~/.claude/local` (`src/main/env.ts:14-57`, `:118-139`). `refreshPath()` lee antes el `PATH` del login shell (`env.ts:88`).
- `spawnable()` resuelve los `.cmd` de npm en Windows sin usar un shell (`env.ts:141`).
- Salud muestra versión o aviso con enlace de instalación; no instala nada (`src/main/health.ts:25-48`).
- La cuenta se consulta con `claude auth status --json` (`src/main/account.ts:9-25`).

`resolveTool`, `childEnv` y `spawnable` sirven tal cual para detectar la CLI `ollama`.

### 3.2 Inicialización de sesiones

- **Interactivas (A+B).** El renderer pide una terminal con `TermCreateReq.command` (`src/shared.ts:100-108`); el main abre la shell del usuario y **escribe** el comando (`terminal.ts:99-111`). `withSession()` agrega `--session-id <uuid>` para que la pestaña y la sesión compartan identidad (`Terminal.tsx:130-137`).
- **Headless.** `spawn` sin shell, con `cwd` = repo y `childEnv()`.
- `shellEnv()` elimina las variables de una sesión padre de Claude y conserva las de autenticación, proveedor y modelo (`terminal.ts:36-59`).

Comandos exactos:

```text
claude
claude --session-id <uuid>
claude --continue
claude --resume
claude --resume <uuid>
claude --agent <name> [--session-id <uuid>]
claude '<prompt>' [--session-id <uuid>]          # PR: revisar / investigar checks

# Asistente (assistant.ts:161)
claude -p <question> --output-format stream-json --verbose --include-partial-messages
  --append-system-prompt <SYSTEM> --allowedTools Read Grep Glob
  --disallowedTools Bash Edit Write NotebookEdit WebFetch WebSearch Read(**/.env*)
    Read(**/*.pem) Read(**/*.key) Read(**/*secret*) Read(**/*credential*) Read(**/id_rsa*)
  --permission-mode dontAsk (--session-id | --resume) <uuid>

# Explicar diagrama (diagrams/manager.ts:198)
claude -p <prompt> --output-format json --allowedTools … --disallowedTools … --permission-mode dontAsk

# Pregunta sobre la base (database/managerDb.ts:115): sin herramientas
claude -p <prompt> --output-format json --disallowedTools Bash Edit Write Read Grep Glob
  WebFetch WebSearch NotebookEdit --permission-mode dontAsk
```

Ninguna invocación pasa `--model`, `--settings` ni variables de proveedor: manda la configuración del usuario.

### 3.3 Creación y configuración de agentes (B, con listado en A)

- Un agente es `<repo>/.claude/agents/<name>.md` con frontmatter `name`, `description`, `tools`.
- MateIDE los lista (`src/main/agents.ts:24-41`), incluso desde una rama sin checkout (`sourceFor`).
- Trae cuatro: `mate-help`, `mate-backend`, `mate-frontend`, `mate-test`, en `resources/agents/` (es) y `resources/agents/en/`. Se copian solo si el usuario lo pide y no se sobrescriben sin confirmación (`agents.ts:43-99`).
- Se invocan desde la sección Agentes (`src/renderer/Agents.tsx:91,107`), el menú de la terminal (`Terminal.tsx:1014-1025`), `@nombre` en el prompt de la shell (`src/renderer/suggest.ts:193`) o `@@` dentro de Claude, que inserta `@agent-<name>` (`suggest.ts:130-141`).
- No hay editor de agentes ni campos de proveedor, modelo, presupuesto, timeout o iteraciones.

### 3.4 Roles, personalidades y system prompts

- El rol es el cuerpo del `.md` del agente; lo interpreta Claude Code (B).
- El único system prompt propio es el del Asistente (`assistant.ts:93-106`), con un índice compacto del repo (`assistant.ts:76-91`), enviado con `--append-system-prompt`, es decir, **sumado** al prompt base de Claude Code.
- Diagramas y base de datos usan prompts de un solo turno que exigen JSON y validan la respuesta contra evidencia o esquema (`diagrams/manager.ts:167-187`, `:197`; `managerDb.ts:114`, `:123-138`). Este patrón ya es neutral respecto del modelo.

### 3.5 Envío, recepción y streaming

- **Terminal:** bytes crudos; la salida se agrupa cada 8 ms o 64 KB (`terminal.ts:92-108`). La UI es la TUI de Claude.
- **Envío programático:** `TerminalPanel.send` pega el texto en la pestaña de la sesión y manda Enter (`Terminal.tsx:829-844`); lo usa el Decision Center para responder (`App.tsx:427-435`).
- **Asistente:** NDJSON; consume `stream_event` (`content_block_start`, `text_delta`), `assistant` (`tool_use`) y `result` (`assistant.ts:177-210`). Al renderer llegan eventos propios `delta | tool | done | error` por `assistant:event`. Ese contrato es reutilizable por cualquier proveedor.
- **Observación:** lectura por offset con un tick de 2 s (`observe/service.ts:168`, `:537-574`) y eventos `delta`/`hb` por `observe:event`.

### 3.6 Historial, persistencia y recuperación

| Dato | Dónde | Dueño |
|---|---|---|
| Conversaciones de sesiones | `~/.claude/projects/<cwd-codificado>/<id>.jsonl` y `<id>/subagents/` | B |
| Conversaciones del Asistente | `userData/assistant/<sha1(root)>.json`, máx. 60 (`assistant.ts:34-51`) | A (contexto del modelo en B, vía `--resume`) |
| Pestañas restaurables | `localStorage` del renderer (`Terminal.tsx:500-520`) | A |
| Emparejado pantalla↔sesión | `matchSessions.ts:33-57` | A sobre formato B |
| Historial de prompts | derivado de transcripts (`prompts.ts:90`, `:183`) | A sobre formato B |
| Flujos / trazas | `claude.ts:129-304` | A sobre formato B |

Retomar usa `claude --resume <id>`, con advertencia si la sesión puede seguir viva (`src/renderer/missionModel.ts:215-280`). El **handoff** resume una sesión larga sin llamar a ningún modelo (`src/main/handoff.ts:27-80`) y abre una sesión nueva (`App.tsx:436-443`).

### 3.7 Tokens, contexto, costos y métricas

- Fuente: el campo `usage` de cada respuesta en los transcripts: `input_tokens`, `output_tokens`, `output_tokens_details.thinking_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (`usage.ts:28-37`).
- Deduplicación por `message.id`, porque una respuesta se repite en varias líneas (`usage.ts:42-55`, `observe/reduce.ts` en `applyLine`, mapa `counted`).
- Agregados por sesión, agente, modelo, día y rama (`usage.ts:85-146`, `src/renderer/Usage.tsx`, `usageModel.ts`).
- Contexto actual = `input + cache_read + cache_creation` de la última respuesta del hilo principal (`observe/reduce.ts`, `contextTokens`; `App.tsx:317-321`).
- La ventana máxima **se adivina**: 200 000, o 1 000 000 si se supera (`Terminal.tsx:231`). Con modelos locales esta heurística es incorrecta.
- **Costos: no existen.** La pantalla muestra solo tokens.
- No se miden tiempo al primer token, tokens/s ni tiempo de carga.

**Inconsistencia encontrada (verificada en código):** `claude.ts` (Flujos y Live Tasks antiguos) suma `usage` por línea, sin deduplicar por `message.id` (`claude.ts:104-111`, `:163-169`, `:413-416`), a diferencia de `usage.ts` y `observe/reduce.ts`. Según el comentario de `usage.ts:8-9`, esto sobrecuenta en respuestas de varios bloques. Conviene resolverlo antes de unificar métricas.

### 3.8 Archivos, comandos y permisos

- Lectura, escritura, edición y ejecución hechas por agentes: **100 % Claude Code (B)**. MateIDE solo las muestra, a partir de los bloques `tool_use`/`tool_result` (`observe/reduce.ts`, `classifyTool`).
- MateIDE lee archivos para su propio visor (`src/main/quickopen.ts`, `source.ts`); no ofrece herramientas de escritura a ningún modelo.
- **Permisos y aprobaciones manuales:** los gestiona la TUI de Claude. MateIDE no puede ver un permiso pendiente, porque el transcript solo registra la decisión después (`observe/attention.ts:12`, `shared.ts:707`). `approvalTools` está vacío por defecto (`attention.ts:24`).
- En modo headless se usa `--permission-mode dontAsk` con listas de herramientas. La lista denegada es un control delegado en Claude Code; con otro runtime habría que implementarlo en MateIDE.

### 3.9 Interacción entre agentes y coordinación

- La delegación la hace Claude Code con la herramienta `Agent`/`Task`. `mate-help` es un orquestador definido solo en texto.
- MateIDE **no coordina**: reconstruye el árbol padre/hijo (`observe/view.ts`, `buildSession`), clasifica el motivo de delegación por nombre (`claude.ts:68-79`) y marca delegaciones caras (`src/renderer/delegation.ts:26-33`).
- Mission Control y Decision Center detectan preguntas (`AskUserQuestion`, `ExitPlanMode` y un detector de texto libre sin modelo, `observe/question.ts`) y devuelven la respuesta a la terminal. El estado personal es propio de MateIDE (`src/decisions/`, `src/main/decisionStore.ts`).
- No hay scheduler, colas, dependencias entre tareas, límites de concurrencia ni bloqueo de archivos.

### 3.10 Proyectos, Git y revisión de código

- Ramas, checkout, sync y worktrees: `git` (A/D), `src/main/source.ts`, `sync.ts`, `workspaces.ts`.
- Los workspaces atribuyen sesiones a worktrees por el `cwd` del transcript (`observe/service.ts:658-683`, `workspaces.ts:152`, `:418`).
- PRs: listar, ver diff, aprobar y mergear con `gh` (`src/main/github.ts`). Ningún modelo interviene.
- «Revisar con Claude» y «Revisar checks» abren `claude '<prompt>'` en una terminal; el modelo usa `gh` por su cuenta (`src/renderer/PrPanel.tsx:66-80`).

### 3.11 Cancelación y errores

| Flujo | Cancelación | Errores |
|---|---|---|
| Terminal | `proc.kill()` (`terminal.ts:140-150`) | mensajes al crear (`terminal.ts:62-87`) |
| Asistente | `SIGTERM`; `SIGKILL` a los 10 min (`assistant.ts:112-121`, `:172`) | stderr recortado, `is_error`, código de salida (`:211-221`) |
| Diagramas | `SIGKILL`, límite 5 min | conserva el diagrama estático |
| Base de datos | `SIGKILL`, límite 120 s | valida op, tabla y columna |
| Sesión externa | `SIGINT` y luego `SIGTERM` al proceso `claude` identificado; si es ambiguo no hace nada (`claude.ts:534-570`) | mensaje explicativo |

No se puede detener un subagente individual: se interrumpe toda la sesión (`claude.ts:542-548`). `stopSession` usa `ps` y `/proc`, por lo que en Windows no hay `ps` disponible y la función no encontrará el proceso (hipótesis, no probado).

### 3.12 Otras funcionalidades encontradas

- **Catálogo** de skills, comandos y hooks con su uso (`src/main/catalog.ts`).
- **Memoria** del proyecto, solo lectura (`src/main/memory.ts`).
- **Salud** de la configuración `.claude/` (`src/main/health.ts:37-112`).
- **Notificaciones** por transiciones de sesiones observadas y GitHub (`src/notify/`, `src/main/notify.ts`).
- **Registro de procesos**: lee `~/.claude/sessions/<pid>.json`, no documentado y tratado como evidencia opcional (`observe/procs.ts`).
- Sin modelo: notas (SQLite), diagramas y base de datos estáticos, quick open, visor, temas, i18n, zoom, actualizaciones.

## 4. Matriz de reutilización (estrategia nativa con Ollama)

**Método de conteo.** Cada fila es una funcionalidad relacionada con IA, con el mismo peso. No se cuentan las funciones sin relación con modelos (Git, notas, temas, etc.), para no inflar el resultado.

- **Total**: sirve sin cambios de lógica, o el mecanismo genérico ya alcanza.
- **Parcial**: se conserva UI, contrato o lógica, pero hay que cambiar la fuente de datos, el ejecutor o partes acopladas al formato de Claude.
- **Nula**: hoy la aporta Claude Code o es específica de él; hay que construirla (o no aplica).

Complejidad: B (≤1 día), M (2–5 días), A (más de 5 días). Es una estimación, no una medición.

| # | Funcionalidad | Capa | Implementación actual | Dependencia de Claude | Reutilizable | Alternativa Ollama | Complejidad |
|---|---|---|---|---|---|---|---|
| 1 | Detección de la CLI/proveedor | A | `env.ts`, `health.ts` | Baja (nombre) | Total | `resolveTool("ollama")` + `GET /api/version` | B |
| 2 | Terminal integrada | A | `terminal.ts`, `Terminal.tsx` | Nula | Total | La misma | B |
| 3 | Envío de texto a una sesión de terminal | A | `Terminal.tsx:829` | Baja | Total | Igual, para CLIs; el chat nativo no lo necesita | B |
| 4 | Lanzar / continuar / retomar sesiones | A+B | comandos `claude` | Alta | Nula | `ConversationStore` propio | M |
| 5 | Restaurar pestañas y emparejar sesiones | A | `Terminal.tsx:920`, `matchSessions.ts` | Alta | Nula | Id de conversación propio | M |
| 6 | Listado de agentes del repo | A | `agents.ts` | Media (`.claude/agents`) | Total | Mismos archivos como definición de rol | B |
| 7 | Agentes incluidos e instalación | A | `agents.ts`, `resources/agents` | Media (nombres de tools) | Parcial | Reusar textos; mapear `tools` | B |
| 8 | Ejecución de agentes | B | `claude --agent` | Total | Nula | `AgentRuntime` propio | A |
| 9 | Menciones `@` y sugerencias | A | `suggest.ts` | Alta (sintaxis CLI) | Parcial | Destino configurable por proveedor | M |
| 10 | System prompt e índice del repo | A | `assistant.ts:76-106` | Baja | Parcial | Reusar; agregar prompt base y contexto, porque no hay prompt de Claude Code | B |
| 11 | UI de chat (Asistente) | A | `Assistant.tsx`, `Markdown.tsx` | Baja | Total | Misma UI y eventos `AssistantEvent` | B |
| 12 | Ejecución y streaming del chat | B+C | `claude -p stream-json` | Total | Nula | `POST /api/chat` con `stream` | M |
| 13 | Persistencia de conversaciones del Asistente | A | `assistant.ts:23-66` | Media (`sessionId`) | Parcial | Guardar mensajes completos, métricas y proveedor | M |
| 14 | Herramientas de lectura y búsqueda | B | `--allowedTools` | Total | Nula | Tool registry propio | A |
| 15 | Escritura, edición y ejecución de comandos | B | Claude Code | Total | Nula | Tool registry con sandbox de rutas | A |
| 16 | Permisos y aprobaciones | B | TUI de Claude | Total | Nula | Controlador de permisos y diff | A |
| 17 | Subagentes y delegación | B | tool `Agent` | Total | Nula | Orquestador propio | A |
| 18 | Árbol y estado de agentes (Live Tasks) | A | `observe/`, `LiveTasks.tsx` | Alta (JSONL) | Parcial | Emitir `ObservedSession` desde el runtime propio | M |
| 19 | Flujos / trazas | A | `claude.ts`, `Flows.tsx` | Alta | Parcial | Adaptador a `SessionTrace` | M |
| 20 | Mission Control y Decision Center | A | `missionModel.ts`, `decisions/` | Media | Parcial | Mismo modelo `Attention`; respuesta vía API | M |
| 21 | Notificaciones | A+D | `notify/` | Baja (consume `ObservedSession`) | Total | Igual si se emite el mismo modelo | B |
| 22 | Contabilidad de tokens | A | `usage.ts` | Alta (formato `usage`) | Parcial | `prompt_eval_count`, `eval_count` en un registro propio | M |
| 23 | Pantalla de gasto | A | `Usage.tsx`, `usageModel.ts` | Baja | Parcial | Agregar dimensión proveedor; caché «no disponible» | B |
| 24 | Indicador de contexto | A+C | `Terminal.tsx:231` | Alta (ventana adivinada) | Parcial | `num_ctx` real y `context_length` de `/api/show` | B |
| 25 | Costos | — | No existe | — | Nula | Módulo nuevo opcional | M |
| 26 | Historial de prompts | A | `prompts.ts`, `Prompts.tsx` | Alta | Parcial | Segunda fuente: conversaciones propias | M |
| 27 | Handoff de sesión / compactación | A (compactación en B) | `handoff.ts` | Alta | Parcial | Reusar plantilla; `ContextManager` para compactar | M |
| 28 | Detener una ejecución externa | A | `claude.ts:534` | Alta | Nula | `AbortController` sobre la petición HTTP | B |
| 29 | Revisar PR / checks con IA | A | `PrPanel.tsx` | Media (comando) | Parcial | Requiere runtime con herramientas (`gh`) | M |
| 30 | Explicar diagramas | A | `diagrams/manager.ts` | Baja (solo el ejecutor) | Parcial | Leer las líneas en MateIDE, enviarlas y pedir salida estructurada | M |
| 31 | Preguntas sobre la base | A | `managerDb.ts` | Baja (solo el ejecutor) | Parcial | `POST /api/chat` con `format` | B |
| 32 | Catálogo de skills/comandos/hooks | B | `catalog.ts` | Total | Nula | No aplica a Ollama nativo | — |
| 33 | Memoria del proyecto | B | `memory.ts` | Total | Nula | Memoria propia (fase posterior) | M |
| 34 | Salud de la configuración | A | `health.ts` | Alta | Parcial | Sumar chequeos de Ollama | B |
| 35 | Cuenta y plan | A | `account.ts` | Total | Nula | No aplica; estado de conexión en su lugar | B |

### Totales

| Clasificación | Filas | Cantidad | Porcentaje |
|---|---|---|---|
| Total | 1, 2, 3, 6, 11, 21 | 6 | 17,1 % |
| Parcial | 7, 9, 10, 13, 18, 19, 20, 22, 23, 24, 26, 27, 29, 30, 31, 34 | 16 | 45,7 % |
| Nula | 4, 5, 8, 12, 14, 15, 16, 17, 25, 28, 32, 33, 35 | 13 | 37,1 % |

- Con algo reutilizable (total + parcial): **22/35 = 62,9 %**.
- Ponderado (total = 1, parcial = 0,5): **14/35 = 40 %**.

El porcentaje mide cantidad de funciones, **no esfuerzo**: las filas nulas 8, 14, 15, 16 y 17 concentran la mayor parte del trabajo.

Con **Claude Code + Ollama** el panorama es distinto, porque el runtime no cambia: las filas de la capa B seguirían funcionando en la medida en que el endpoint compatible y el modelo local lo permitan (hipótesis; ver `04-integration-strategies.md`). Habría que revisar al menos la 24 (ventana), la 25, la 35 y los filtros de nombre de modelo (`LiveTasks.tsx:61`).

## 5. Sistema de agentes: insumo para el diseño

**Se puede reutilizar:**

- El formato `.claude/agents/*.md` como definición portable de rol (nombre, descripción, instrucciones, lista de herramientas).
- El modelo de observación `ObservedSession` / `ObservedAgent` / `ExecState` / `Attention` (`shared.ts:701-850`): no menciona a Claude en su estructura y ya soporta árbol padre/hijo, estado, actividad, tokens y contexto. **Es la mejor costura para la UI.**
- El contrato de streaming `AssistantEvent`.
- Workspaces basados en worktrees para aislar agentes que escriben.

**No existe y habría que construir:** runtime (bucle modelo↔herramientas), registro de herramientas, permisos, scheduler, mensajería entre agentes, dependencias entre tareas, presupuestos, timeouts, control de conflictos de archivos y persistencia de ejecuciones.

**Propuestas:**

1. No crear una abstracción que iguale «proveedor de inferencia» y «runtime de agentes». `ClaudeCodeProvider` es un runtime; `OllamaProvider` es inferencia. Un `AgentRuntime` propio consumiría el segundo.
2. Extender la definición de agente con un archivo aparte o claves opcionales (`provider`, `model`, `budget`). Antes de agregarlas al frontmatter hay que verificar cómo trata Claude Code las claves desconocidas.
3. Que las fuentes nuevas produzcan `ObservedSession`, en lugar de imitar el JSONL de Claude.
4. Para elegir proveedor por proceso: agregar un perfil de entorno a `TermCreateReq` y aplicarlo en `shellEnv()`, o pasarlo por `childEnv(extra)` en los headless. Así no se toca la configuración global. Los archivos de inicio de la shell del usuario podrían sobrescribir esas variables (hipótesis a probar).

## 6. Riesgos detectados

- **Formato no contractual.** Gran parte de las funciones depende del JSONL y de `~/.claude/sessions`; una actualización de Claude Code puede romperlas.
- **Dos parsers paralelos** (`claude.ts` y `observe/`, además de `usage.ts` y `prompts.ts`), con reglas distintas de conteo (§3.7).
- **IPC.** `live:stop`, `assistant:*`, `usage:report` y `term:*` no validan el remitente ni el `root` como sí hacen diagramas y base (`index.ts:297-303` frente a `:371-375`). Las nuevas rutas de Ollama deberían seguir el patrón `withRoot` y extenderlo. Detalle en `11-security.md`.
