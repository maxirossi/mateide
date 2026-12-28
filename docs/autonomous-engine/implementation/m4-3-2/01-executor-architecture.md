# Arquitectura

`executor.ts` es el punto de invocación del motor nuevo. `context-builder.ts` arma lo que lee el agente y
`executor-providers.ts` adapta cada proveedor. Todo lo demás se reutiliza.

```mermaid
flowchart TD
  R[pedido con requestId] --> I{¿ya existe?}
  I -- sí --> P[devuelve lo guardado]
  I -- no --> V[estado, tarea, agente, proveedor, permisos, presupuesto, térmica, billing, revisión]
  V -- falla --> X[REFUSED: no hay invocación]
  V --> C[contexto + instrucciones]
  C -- no entra --> X
  C --> S[snapshot] --> E[proveedor en una copia del workspace]
  E --> W{respuesta válida y cambios permitidos}
  W -- no --> F[FAILED: el workspace no se toca]
  W -- sí --> A[aplicar] --> D[decisiones, review/QA, resultado, eventos]
```

**Copia de trabajo.** El proveedor trabaja en `stagingRoot/<ejecución>/<hash del requestId>/work`, con los archivos de
producto (sin enlaces ni dependencias; para proveedores externos, sin `.env` ni archivos que parezcan tener secretos).
Solo vuelven los cambios permitidos. Si algo falla, la copia queda para inspección.

**La copia no es un sandbox.** El sistema operativo no impide que un runtime con herramientas propias escriba fuera de
ella; eso depende de su propio modo de permisos, igual que en el motor actual.

El executor no cambia el estado de la ejecución ni declara COMPLETED.
