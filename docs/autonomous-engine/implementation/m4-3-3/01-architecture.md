# Arquitectura

```mermaid
flowchart TD
  P[persona] -->|start / pause / cancel / intervene / branch| L[WorkflowLoop]
  L -->|next: solo lee| DB[(SQLite)]
  L -->|invoke| E[AgentExecutor] --> F[proveedor simulado]
  L -->|suites en sandbox| T[TestRunner] 
  L -->|transiciones| C[ExecutionController] --> DB
  C -->|complete| G[10 gates]
  L --> H[HumanControl: checkpoints y ramas]
```

| Archivo | Qué hace |
|---|---|
| `workflow.ts` | el bucle: `next()` decide, `act()` ejecuta |
| `scheduler.ts` | tareas hechas, siguiente tarea, dependientes |
| `executor.ts` | roles nuevos: analyst, test_author, validator, diagnostician; confirmación de corte |
| `store.ts` | migración 10: `ai_workflows`, `ai_workflow_steps` |

No depende de React, Electron ni de una ventana. El estado de la ejecución sigue siendo el de la máquina de M4.2; no
se agregó ningún estado.
