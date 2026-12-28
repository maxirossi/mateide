# Arquitectura actual

Todo lo de esta página es **VERIFIED** salvo donde se indique. Hay **dos caminos de ejecución distintos**.

```mermaid
flowchart LR
  UI[Renderer React] -- IPC --> MAIN[Main Electron]
  subgraph A[Camino A: motor propio]
    MAIN --> ENG[Engine] --> ST[(ai.sqlite)]
    ENG --> OLL[Ollama]
    ENG --> CLI["claude -p (experimental)"]
    ENG --> SBX[Sandbox Landlock]
  end
  subgraph B[Camino B: terminal nativa]
    TERM[Terminal + claude interactivo] --> SKILL[skill mate-start] --> SUB[subagentes mate-*]
    TERM --> HOOK[mate-hook.mjs] --> NS[(state.sqlite)]
    TERM --> TR[(transcripts)]
  end
  MAIN --> LC[LifecycleManager] --> TR
  MAIN --> AUD[ExecutionAuditService] --> TR
```

## Componentes
| Componente | Archivos | Responsabilidad | Interfaz pública | Depende de | Limitaciones | Reutilizar / cambiar |
|---|---|---|---|---|---|---|
| Catálogo de agentes | `autonomous/agents-v3.ts`, `agents.ts`, `docs/autonomous/10-agents-v3.md` | 25 perfiles; prompts | `AGENTS`, `agentByRole`, `V3_PROFILES` | — | El motor tipa 4 ids (`AgentId`); el modo nativo instala 11 | Reutilizar; agregar capacidades declaradas por perfil |
| Instalación nativa | `claudeNative/project.ts`, `resources/claude-native/*` | Escribe agentes, skills y hook en el proyecto | `installNative`, `nativeState` | `agents.ts` | El asistente ofrece perfiles que aquí no se instalan | Reutilizar para el modo manual |
| Integración Claude | `autonomous/providers/claude-cli.ts`, `stream-json.ts` | Lanza `claude -p` aislado | `ClaudeCodeProvider.execute/chat`, `claudeArgs` | billing | Sin sesión persistida; `--safe-mode` desactiva hooks; nunca probado con inferencia real | Base del adaptador |
| Ollama | `autonomous/ollama.ts`, `providers/ollama-execution.ts` | Inferencia local | `InferenceProvider`, `OllamaProvider` | — | Calidad limitada por modelo (docs `08-known-limitations`) | Reutilizar |
| Contratos de proveedor | `providers/types.ts`, `config.ts`, `consent.ts` | Tipos, autorización por carpeta | `AIProvider`, `AgentExecutionProvider`, `ProviderCapabilities` | — | No describe capacidades de control | Extender |
| Runtime | `autonomous/engine.ts` (2223 líneas) | Plan, implementación, validación, corrección, cierre | `start` (381), `resume`, `cancel`, `detail` | casi todo lo de `autonomous/` | Un run a la vez; Python/web propios; archivo monolítico | Extraer por partes |
| Workflow | `engine.ts` `drive` (614), `converge` (1948) | Secuencia fija en código | — | — | No declarativo | Separar la secuencia de las reglas |
| Máquina de estados | `machine.ts` (run y task), `lifecycle/state.ts` (nativo) | Transiciones válidas / estado desde evidencia | `assertRunTransition`, `graphError`, `evaluate` | — | Dos modelos distintos | Unificar el vocabulario |
| Tareas | `store.ts` `ai_tasks`, `ai_task_attempts`; `schema.ts` `parsePlan` | DAG con intentos | `addTasks`, `setTaskStatus` | SQLite | Sin paralelismo ni replanificación | Reutilizar |
| Skills | `mate-start.md`, `mate-resume.md` | Orquestación en prosa | slash commands | Claude Code | El modelo puede no seguirla | Solo modo manual |
| Hooks | `mate-hook.mjs` | Registra estado; niega delegar sin cuota; exige suscripción | eventos de Claude Code | `node:sqlite` | Casi solo observa | Reutilizar como guardia |
| Sesiones | `main/claude.ts`, `lifecycle/analyze.ts`, `main/observe/*` | Lee transcripts | `analyzeSession`, `responsesOf` | formato interno | Formato no contractual | Solo observación |
| Auditoría | `src/audit/*`, `main/audit.ts` | Informe reproducible | `ExecutionAuditService.generate` | lifecycle | La fuente del motor es básica | Reutilizar; enriquecer `engineSource.ts` |
| Tokens | `ai_usage`, `main/usage.ts` | Consumo por request | `addUsage`, `usageReport` | — | Dos contabilidades | Unificar por invocación |
| Persistencia | `autonomous/store.ts`, `lifecycle.sqlite`, `state.sqlite` | SQLite con migraciones | `Store` | `node:sqlite` | Sin revisiones de código ni hallazgos como entidad | Migraciones nuevas |
| Permisos | `permissions.ts` | Denegar por defecto, auditado | `PermissionManager` | Store | Solo motor propio | Reutilizar tal cual |
| Sandbox | `sandbox.ts`, `webhost.ts`, `preflight.ts` | Landlock + seccomp + rlimits | `LinuxSandbox`, `spawnConfined` | Python, Linux x86_64 | Sin red; harness Python | Generalizar runners |
| Gates y contrato | `gates.ts`, `contract.ts`, `expectations.ts` | Requisitos y hallazgos | `Finding`, `fingerprint`, `buildContract` | — | Atados a Python/web | Reutilizar `Finding` y `fingerprint` |
| Térmica | `thermal.ts` | Corta a 90 °C | `systemThermal` | sensores Linux | — | Reutilizar |
| IPC | `preload/index.ts`, `main/*.ts` (`ai:*` 15, `audit:*` 4, `lifecycle:*` 6) | Puente con validación de origen | `window.mate.*`, `fromApp` | Electron | — | Agregar canales |
| Bus de eventos | `Engine.onEvent` → `ai:event`; `ai_run_events` | Eventos persistidos y empujados a la UI | `RunEvent`, `EventType` | — | **VERIFIED** (`08-known-limitations`): no alimentan Mission Control; existe `lifecycle/engineNotice.ts` para avisos | Un solo flujo de eventos |
| Contratos de resultado | `schema.ts` (`Plan`, `DeveloperReply`, `QaTests`, `Review`, `Diagnosis`), `result.json` | Validación de respuestas | `check`, `parseJson` | — | No atados a una revisión | Extender (ver 06) |
| Billing | `billing/claudeBillingPolicy.ts`, `claudeGate.ts` | Solo suscripción, falla cerrado | `claudeBilling().assert` | `claude auth status` | La confirmación de usage credits es manual | Reutilizar tal cual |
| Tests | `scripts/test-*.mjs`, `scripts/fixtures/fake-claude.mjs` | Sin inferencia | `npm test` | Node | — | Base de la estrategia (16) |
