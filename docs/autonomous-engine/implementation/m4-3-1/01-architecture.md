# Arquitectura

| Módulo | Responsabilidad |
|---|---|
| `content.ts` | JSON canónico, redacción, contenidos por SHA-256, versiones de agentes |
| `provenance.ts` | snapshot antes y después de cada invocación; consultas por versión |
| `lineage.ts` | qué puede ver una ejecución: lo propio y lo del padre hasta el fork |
| `registry.ts` | decisiones técnicas inmutables + eventos de estado |
| `instructions.ts` | alcance, precedencia y bloque que entra al prompt |
| `comparison.ts` | diferencias y consumo heredado / incremental |

```mermaid
sequenceDiagram
  participant E as Executor (M4.3.2)
  participant P as Provenance
  participant L as Ledger
  participant DB as SQLite
  participant M as Proveedor
  E->>P: invoke(agente, request)
  P->>L: invoke()
  L->>DB: invocación PENDING → RUNNING
  P->>DB: instrucciones + decisiones aplicables
  P->>DB: contenidos + snapshot (transacción)
  P->>M: send(request congelado, el mismo que se hasheó)
  M-->>P: respuesta
  L->>DB: estado, revisión de salida, uso
  P->>DB: responseHash, duración, outcome (una sola vez)
```

Si el snapshot no puede escribirse, el proveedor no se llama.

```mermaid
erDiagram
  ai_runs ||--o{ ai_invocations : tiene
  ai_invocations ||--o| ai_invocation_snapshots : "condiciones"
  ai_invocation_snapshots }o--|| ai_contents : hashes
  ai_contents }o--|| ai_blobs : "contenido guardado"
  ai_agent_versions }o--|| ai_contents : definición
  ai_invocations ||--o{ ai_invocation_interventions : incorporó
  ai_interventions ||--o{ ai_invocation_interventions : ""
  ai_decisions ||--o{ ai_decision_events : estados
  ai_decisions |o--o| ai_decisions : reemplaza
```
