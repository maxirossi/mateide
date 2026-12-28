# Cuándo está verificado

Solo `ExecutionController.complete()` escribe COMPLETED, con los diez gates de M4.2 sobre el workspace actual. El bucle
además exige: ninguna tarea pendiente, ninguna decisión propuesta contra una de la persona, y no reintenta una
validación fallida sobre la misma revisión (BLOCKED: VALIDATION_UNRESOLVED).

El autor no puede aprobar su trabajo (lo impide el ledger). Lo que un agente declara solo puede restar.

Verificado no significa correcto: significa que lo que se ejecutó pasó.
