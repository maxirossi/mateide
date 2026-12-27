# 13 · Persistencia y migraciones

Commit `668f5d8`. **[V]** verificado · **[P]** propuesta.

## 1. Estado actual [V]

Raíz: `<appData>/MateIDE` o `MATEIDE_USER_DATA` (`src/main/index.ts:41`).

| Dato | Formato y ruta | Robustez | Código |
|---|---|---|---|
| Ajustes | `settings.json` | Escritura no atómica; si no se lee, `{}` | `index.ts:45-70` |
| Notas | `mateide.sqlite` (`node:sqlite`, WAL) | Migración por columnas, sin número de versión | `db.ts:8-47` |
| Asistente | `assistant/<sha1:16>.json` | No atómica, máximo 60 conversaciones; un archivo corrupto se lee como `[]` y la siguiente escritura lo pisa | `assistant.ts:25-48` |
| Decisiones | `decisions/<sha1:20>.json` | `schemaVersion`, atómica con fsync, `.bak`, migraciones, solo lectura ante versiones futuras | `decisionStore.ts` |
| Workspaces | `workspaces.json` | `version: 1`, atómica, aparta el corrupto | `workspaceStore.ts` |
| Diagramas | `diagrams/<repoKey>/<id>.json` | Atómica, `schemaVersion` | `diagrams/store.ts:14-60` |
| Base de datos | `database/<repo>/schema.json` | Por repo o worktree | `database/storeDb.ts` |
| GitHub / observación | `github-seen.json`, `observe-stops.json` | Caché | `github.ts`, `observe/instance.ts:7` |
| UI | `localStorage`: tema, dock, pestañas y sesiones de terminal, preferencias | Del renderer | `theme.ts`, `Terminal.tsx:19-20`, `:250` |

Datos de Claude Code, ajenos a MateIDE y **solo lectura**: `~/.claude/projects/<carpeta>/<sesión>.jsonl` y `subagents/`, `~/.claude/projects/<carpeta>/memory/`, `~/.claude/sessions/` (`transcript.ts:10-15`, `memory.ts:10`, `observe/procs.ts:67`).

## 2. ¿Hace falta otra base de datos?

No. **[P]** Se usa el SQLite que ya existe en la app (`node:sqlite`), en un archivo aparte `ai.sqlite`:

- Las métricas piden agregaciones por día, modelo, proveedor, proyecto y agente. Con JSON por repo habría que releer todo.
- El streaming y las tool calls son inserciones pequeñas y frecuentes.
- Un archivo separado deja `mateide.sqlite` intacto: borrar o no abrir `ai.sqlite` es el rollback.

El asistente actual sigue en sus JSON hasta migrarlo en una fase posterior.

## 3. Qué va dónde [P]

| Dato | Destino |
|---|---|
| Proveedores, endpoint, defaults globales | `ai-config.json` versionado y atómico |
| Overrides por workspace | `ai-config.json`, sección `workspaces[<hash de realpath>]` |
| Perfiles de agente | `ai-config.json`; los de Claude siguen en `.claude/agents/*.md` |
| Modelos | No se persisten como verdad: se consultan a Ollama. Solo caché de `/api/show` por `digest` |
| Conversaciones, mensajes, ejecuciones, tool calls, métricas | `ai.sqlite` |
| Credenciales futuras (OpenAI, etc.) | `safeStorage` de Electron, nunca en JSON ni en SQLite |

No se guardan en el repo del usuario. Se descarta `localStorage` para todo lo de IA.

## 4. Esquema propuesto

```sql
PRAGMA user_version = 1;

CREATE TABLE conversation (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, agent_id TEXT,
  system_prompt TEXT, params_json TEXT, external_session_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  parent_id TEXT,            -- editar y regenerar crean ramas
  role TEXT NOT NULL, content TEXT NOT NULL, thinking TEXT,
  status TEXT NOT NULL,      -- streaming | done | stopped | error
  created_at INTEGER NOT NULL
);
CREATE TABLE run (
  id TEXT PRIMARY KEY, conversation_id TEXT, parent_run_id TEXT,
  provider TEXT NOT NULL, model TEXT NOT NULL, agent_id TEXT,
  workspace TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, error TEXT
);
CREATE TABLE usage (
  request_id TEXT PRIMARY KEY,   -- clave de deduplicación
  run_id TEXT, message_id TEXT,
  provider TEXT NOT NULL, model TEXT NOT NULL, agent_id TEXT,
  workspace TEXT NOT NULL, at INTEGER NOT NULL,
  input_tokens INTEGER, output_tokens INTEGER,      -- NULL = no disponible
  thinking_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  prompt_eval_ns INTEGER, eval_ns INTEGER, load_ns INTEGER, total_ns INTEGER,
  ttft_ms INTEGER, context_window INTEGER,
  source TEXT NOT NULL           -- reported | estimated
);
CREATE TABLE tool_call (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, name TEXT NOT NULL,
  args_json TEXT, result_excerpt TEXT, decision TEXT NOT NULL,
  started_at INTEGER, ended_at INTEGER, error TEXT
);
CREATE INDEX idx_usage_ws_at ON usage (workspace, at);
CREATE INDEX idx_message_conv ON message (conversation_id, created_at);
```

Sin claves foráneas de `usage` hacia `conversation`: borrar un chat no debe borrar el gasto registrado.

## 5. Compatibilidad y migraciones [P]

- No tocar los transcripts de Claude ni sus JSON actuales. Los tokens de Claude se **leen** como hoy (`usage.ts`) y se unen en el momento de la consulta; no se copian a `usage`, para no contar dos veces. Una sesión de Claude Code contra Ollama queda en los transcripts, así que tampoco se registra aparte: se etiqueta por proveedor.
- Migraciones con `PRAGMA user_version`, en transacción, con copia `.pre-migration` antes de alterar.
- Base de versión futura: abrir en solo lectura, como `DecisionStore`.
- Base corrupta: apartarla (`.corrupt-<ts>`), no sobrescribirla, y avisar.
- `foreign_keys = ON`, `journal_mode = WAL`, permisos `0600`.
- Contenido de conversaciones: ofrecer retención configurable y borrado. Redactar `args_json` y `result_excerpt` con `redact()`.
- Atención: en Linux `userData` puede incluirse en copias de seguridad del usuario; documentar la ubicación.

## 6. Identidad del workspace

Hoy hay tres claves distintas para lo mismo: `sha1(root)` de 16 (`assistant.ts:37`), de 20 (`decisionStore.ts`, `projectKey`) y `sha1(realpath)` de 16 (`diagrams/store.ts:18-26`). **[P]** Para IA usar `sha1(realpath(root))` completo y guardar la ruta legible aparte. No cambiar las claves existentes.
