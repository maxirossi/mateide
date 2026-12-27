# Arquitectura

El motor (`src/autonomous/`) no depende de React ni de Electron y corre sin interfaz (`scripts/test-autonomous.mjs`, `scripts/e2e-autonomous.mjs`).

```mermaid
flowchart LR
  UI[Autonomous.tsx] -- IPC ai:* validado --> M[src/main/autonomous.ts]
  M --> E[Engine · orquestador]
  E --> P[OllamaProvider] --> O[(Ollama 127.0.0.1)]
  E --> R[ToolRegistry] --> PM[PermissionManager]
  R --> W[Workspace] 
  R --> S[LinuxSandbox]
  E --> DB[(ai.sqlite)]
  E -- eventos --> M -- ai:event --> UI
```

| Archivo | Responsabilidad |
|---|---|
| `types.ts` | Contratos y límites por defecto |
| `machine.ts` | Estados válidos y grafo de dependencias |
| `engine.ts` | Workflow, orquestación, presupuestos y validación |
| `agents.ts` | Catálogo de agentes |
| `schema.ts` | JSON Schema enviado al modelo y validación en tiempo de ejecución |
| `ollama.ts` | Cliente REST nativo, solo loopback |
| `tools.ts` | Registro de herramientas |
| `permissions.ts` | Autorizaciones y auditoría |
| `workspace.ts` | Rutas canónicas y escritura segura |
| `sandbox.ts` | Aislamiento y evidencia de tests |
| `context.ts` | Contexto acotado |
| `store.ts` | SQLite y migraciones |

## Decisiones

- **Salida estructurada en lugar de tool calling nativo.** El modelo devuelve acciones en JSON; se validan contra el registro antes de ejecutar.
- **El orquestador es código.** No hace llamadas al modelo: despacha, reintenta y resume de forma determinista. No hay replanificación automática.
- **Aislamiento propio con Landlock + seccomp.** En Ubuntu 24.04, AppArmor bloquea los user namespaces que usa `bubblewrap` (verificado en el equipo de desarrollo). El lanzador es Python de la librería estándar.
- **Sin dependencias nuevas.** `node:sqlite`, `fetch` y un validador de esquemas propio.
- **QA escribe solo cuerpos de tests.** El motor arma el archivo y los imports, fuera del workspace.
- **El plan del modelo se normaliza.** Se fusionan las tareas que comparten archivo, se descartan las que no producen ninguno y las frases de comportamiento del requerimiento se agregan como criterios.
- **Claude Code no cambia.** No se migró nada de la integración existente.
- **Eventos propios.** No se reutilizan Live Tasks ni Mission Control: su ingesta depende de los transcripts de Claude.
