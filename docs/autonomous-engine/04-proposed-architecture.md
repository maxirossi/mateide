# Arquitectura propuesta (PROPOSED)

```mermaid
flowchart TB
  UI --> API[IPC execution:*]
  API --> ORC[Orchestrator]
  ORC --> WF[Workflow definition]
  ORC --> SM[State machine]
  ORC --> EX[AgentExecutor] --> PA{ProviderAdapter}
  PA --> C[Claude -p]
  PA --> O[Ollama]
  PA -.-> X[OpenAI u otros, futuro]
  ORC --> VAL[Validation + Quality gates] --> SBX[Sandbox]
  ORC --> REPO[(ExecutionRepository: ai.sqlite)]
  REPO --> AUD[AuditService]
```

El orquestador **no es un LLM**. Planificar es una invocación más, cuya salida se valida.

| Componente pedido | Decisión | Base | Justificación |
|---|---|---|---|
| OrchestratorEngine | Evolucionar | `Engine` | Ya coordina; se adelgaza |
| WorkflowEngine | Nuevo, mínimo | `drive`/`converge` | Un arreglo de pasos con condiciones; sin DSL ni editor |
| TaskScheduler | Función, no servicio | `nextTask`, `graphError` | Serial en el MVP |
| AgentRegistry | Existe | `agents.ts` | Agregar `canWrite`, `canApprove` |
| AgentExecutor | Extraer | `ask`, `executionEvent` | Único lugar que llama proveedores y registra invocaciones |
| ProviderAdapter | Extender | `AIProvider`, `AgentExecutionProvider` | Sumar capacidades de control |
| ExecutionStateMachine | Evolucionar | `machine.ts` | Ver 05 |
| ValidationEngine | Extraer | `validate*`, `gates.ts` | Verificadores por stack |
| QualityGateEngine | Nuevo, función pura | `lifecycle/state.ts` `validate` | La decisión de cierre debe ser testeable sola |
| RetryPolicy | Extraer | límites de `converge`, `fingerprint` | Datos, no clase |
| BudgetManager | Extraer | `RunLimits` | Un punto que autoriza cada invocación |
| ContextManager | Extender | `context.ts` | Ver 10 |
| ArtifactManager | Fusionar con revisiones | `ai_artifacts`, checkpoints | Evita dos fuentes |
| FindingRegistry | Nuevo (tabla) | `Finding` | Hoy se pierden |
| ExecutionRepository | Existe | `store.ts` | Migraciones |
| RecoveryService | Existe como métodos | `recover`, `requeueInterrupted` | No separar aún |
| AuditService | Existe | `src/audit` | Alimentarlo desde el repositorio |

Módulos nuevos reales: `executor.ts`, `workflow.ts`, `gatePolicy.ts`, `revision.ts`, `findings.ts`. El resto es mover código con sus tests en verde.

## Alternativas descartadas
| Alternativa | Por qué no |
|---|---|
| Reforzar el skill y los hooks | El modelo sigue decidiendo el orden y el cierre |
| Claude Agent SDK | La documentación pide API key para productos: contradice costo cero |
| Agent teams / workflows de Claude Code | Ata el motor a un proveedor |
| Motor externo (colas, orquestadores) | Peso sin beneficio para un proceso local |
