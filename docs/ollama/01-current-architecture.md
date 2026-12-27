# 01 · Arquitectura actual de MateIDE

Auditoría por lectura de código de `maxirossi/mateide`, rama `main`, commit `668f5d8` (0.1.0-alpha.3), el 2026-12-27. No se compiló ni se ejecutaron tests. Los números de línea corresponden a ese commit.

Convención: **[V]** verificado en el código · **[H]** hipótesis sin verificar · **[P]** propuesta.

## 1. Vista general

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React 19, sandbox)"]
    UI[App.tsx + vistas]
    X[Terminal.tsx · xterm.js]
  end
  PL[preload/index.ts · window.mate]
  subgraph Main["Main process"]
    IPC[index.ts · ipcMain.handle]
    PTY[terminal.ts · node-pty]
    AS[assistant.ts · claude -p]
    OBS[observe/ · Observer]
    W[worker_threads: diagramas y DB]
    ST[(userData: SQLite + JSON)]
  end
  CL[[Claude Code CLI]]
  FS[(~/.claude/projects y sessions)]
  UI --> PL --> IPC
  X --> PL
  IPC --> PTY --> CL
  IPC --> AS --> CL
  CL --> FS --> OBS
  IPC --> W
  IPC --> ST
```

**[V]** MateIDE no llama a ningún modelo ni a ninguna API de inferencia. Lanza la CLI `claude` y lee sus archivos locales (`src/renderer/Agents.tsx:9` lo dice explícitamente).

## 2. Procesos y capas

| Área | Hallazgo [V] | Ubicación |
|---|---|---|
| Stack | Electron 45, electron-vite 6, Vite 7, React 19, TypeScript 5.9 | `package.json` |
| Entradas de build | `main/index`, `diagramWorker`, `dbWorker`, preload, renderer | `electron.vite.config.ts:5-12` |
| Main | Ventanas, menú, registro de todos los handlers IPC | `src/main/index.ts:110-154`, `:216-476` |
| Instancia única | Un proceso por carpeta de datos; `second-instance` abre carpetas | `src/main/index.ts:175-184` |
| Ventanas | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` | `src/main/index.ts:117-122` |
| Preload | Un único objeto `window.mate` con `contextBridge.exposeInMainWorld` | `src/preload/index.ts:162` |
| Contrato IPC | Interfaz `MateApi` y tipos compartidos | `src/shared.ts:538` |
| IPC petición | `ipcMain.handle` / `ipcRenderer.invoke` | `src/main/index.ts:222-468` |
| IPC eventos | `webContents.send`: `term:event`, `assistant:event`, `observe:event`, `diagram:event`, `db:event`, `gh:state`, `decisions:changed` | `src/preload/index.ts:38-58`, `:80-91`, `:122-153` |
| Frontend | React sin router; la sección activa es un `useState<Section>` | `src/renderer/App.tsx:48-68`, `:110`, `:543-563` |
| Estado | Hooks locales, un contexto (`ContinueContext`), stores propios con `useSyncExternalStore`. No hay Redux ni Zustand en `package.json` | `src/renderer/Continue.tsx:21`, `src/i18n/useLang.ts` |

## 3. Persistencia y configuración

Detalle en [13-persistence.md](13-persistence.md). Resumen **[V]**:

- `userData` propio (`MateIDE`, sobreescribible con `MATEIDE_USER_DATA`): `src/main/index.ts:41`.
- Configuración global: `settings.json` con `lastRepo`, `agentsOfferDismissed`, `zoom`, `lang`, `checkUpdates` (`src/main/index.ts:45-70`).
- SQLite (`node:sqlite`) solo para notas: `src/main/db.ts`.
- JSON por repositorio para asistente, decisiones, diagramas y base de datos.
- Preferencias de UI en `localStorage` (tema, dock, pestañas de terminal).

**[V]** No existe un archivo de configuración de MateIDE por proyecto dentro del repo. Lo "por proyecto" se guarda en `userData` con un hash de la ruta. Lo único que MateIDE escribe en el repo por IPC, además de operaciones git, son los agentes en `.claude/agents/` cuando el usuario lo pide (`src/main/agents.ts:64-92`).

## 4. Workspaces, terminales y procesos hijos

**Workspaces [V].** Son tarjetas sobre `git worktree`: `src/main/workspaces.ts` (inventario git) y `src/main/workspaceStore.ts` (nombre, archivado). IPC `ws:*` en `src/main/index.ts:277-294`.

**Terminales [V]** (`src/main/terminal.ts`):
- `node-pty`, máximo 12 (`:12`), escrituras de hasta 1 MiB (`:15`).
- Cada terminal pertenece a la ventana que la creó (`owned`, `:120-123`) y muere con ella (`src/main/index.ts:424-433`).
- La salida se agrupa cada 8 ms o 64 KiB (`:92-107`). Es un buen patrón para el streaming de tokens.
- Se quitan las variables de una sesión padre de Claude y se conservan las de auth, proveedor y modelo (`:36-59`). Por eso `ANTHROPIC_BASE_URL` del entorno del usuario llega hoy a las terminales.

**Procesos hijos [V]:**

| Proceso | Uso | Ubicación |
|---|---|---|
| `claude -p` | Asistente | `src/main/assistant.ts:161-219` |
| `claude -p` | Explicación de diagramas | `src/main/diagrams/manager.ts:189-236` |
| `claude -p` | Preguntas sobre el esquema | `src/main/database/managerDb.ts:107-141` |
| `claude auth status` | Cuenta | `src/main/account.ts` |
| `git`, `gh`, `ps` | Repo, GitHub, detener sesiones | `src/main/source.ts`, `sync.ts`, `github.ts`, `claude.ts:549-552` |
| login shell | Resolver `PATH` | `src/main/env.ts:64-93` |

`src/main/env.ts` (`resolveTool` `:118`, `childEnv` `:99`, `spawnable` `:141`) ya resuelve binarios en Linux, macOS y Windows, limpia el entorno de AppImage y evita `cmd.exe`. **Se reutiliza directo para detectar `ollama`.**

## 5. Sistema de eventos y observación

**[V]** `Observer` (`src/main/observe/service.ts`, instancia en `observe/instance.ts:7`) sigue los transcripts de Claude por offset de bytes, con un scheduler único y suscriptores por repo (`src/main/index.ts:237-253`). `ProcessRegistry` lee `~/.claude/sessions` (`observe/procs.ts:66-69`).

El modelo de salida (`ObservedSession`, `ObservedAgent`, `ObservedActivity`, con procedencia `observed | inferred | unknown`, `src/shared.ts:693-860`) es en buena parte neutral respecto del proveedor. La ingesta (`reduce.ts`, `tail.ts`, `procs.ts`) depende del formato de Claude Code.

No hay un event bus genérico.

## 6. i18n, temas y plugins

- **i18n [V]:** el texto en español es la clave; diccionarios en `src/i18n/en/*.ts`; `t()` en `src/i18n/index.ts:32`. Todo texto nuevo necesita su entrada en inglés.
- **Temas [V]:** `system | dark | light | matrix` sobre `data-theme` y `data-skin` (`src/renderer/theme.ts`), CSS en `styles.css` y `themes/`.
- **Plugins [V]:** no se encontró un sistema de plugins de MateIDE. La vista Catálogo lista skills, comandos y hooks de Claude Code (`src/main/catalog.ts`), que son de Claude.

## 7. Empaquetado y distribución

**[V]** `electron-builder.yml`: AppImage y deb (x64), NSIS (x64), dmg (x64 y arm64, firma ad-hoc sin notarizar). Actualizaciones por GitHub Releases con confirmación (`src/main/updater.ts`). CI en `.github/workflows/ci.yml` y release en `release.yml`, con smoke tests. `files` es una lista de permitidos (`electron-builder.yml:38-50`): un recurso nuevo, por ejemplo un catálogo de modelos en `resources/`, hay que agregarlo ahí.

**[P]** La integración no requiere dependencias nativas nuevas: HTTP con el `fetch` de Node alcanza.

## 8. Reutilizable para Ollama

| Componente | Reutilización |
|---|---|
| `env.ts` | Detección del binario y entorno de procesos |
| Patrón `assistantSend` / `AssistantEvent` (`delta`, `tool`, `done`, `error`) | Base del streaming de chat |
| `Assistant.tsx` + `Markdown.tsx` | UI de chat con botón de copiar código |
| `CodeView.tsx` + highlight.js | Visor con resaltado |
| `quickopen.ts` (`listRepoFiles`, `readRepoFile`) | Base de `list` y `read_file` (con los arreglos de [11-security.md](11-security.md)) |
| `source.ts`, `status.ts` | Lectura por rama y estado git |
| `DecisionStore` (`Fs` inyectable, escritura atómica, migraciones) | Patrón para persistir conversaciones |
| `redact.ts` | Redacción antes de persistir |
| `terminal.ts` | Ejecutar Claude Code contra Ollama con entorno propio (requiere que `createTerminal` acepte variables; hoy no lo permite) |
| `usage.ts` / `usageModel.ts` | Tipos y agregación de tokens |
| `workspaces.ts` | Aislar agentes que escriben, un worktree por agente |
| `health.ts` | Lugar para avisos de Ollama |

## 9. Lo que no existe [V]

- Abstracción de proveedor: `resolveClaude()` se llama directo desde `assistant`, `account`, `diagrams/manager` y `database/managerDb`.
- Loop de agente, tool calling, registro de herramientas, permisos de herramientas.
- Editor de código: `Editor.tsx` existe pero no hay handler IPC para escribir archivos del repo.
- Cálculo de costos en dinero.
- Cliente HTTP hacia un servicio local.
