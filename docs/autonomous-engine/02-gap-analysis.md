# Análisis de brechas

| Necesidad M4 | Hoy | Brecha | Prioridad | Etiqueta |
|---|---|---|---|---|
| El motor decide el cierre | Motor propio: sí (`converge`, gate final). Nativo: decide el modelo | El camino que funcionó en MateNotes no está controlado | P0 | VERIFIED |
| Resultado atado a la revisión | Solo `ai_artifacts.sha256` por archivo y `qaSha` | No hay hash del árbol | P0 | VERIFIED |
| Claude como ejecutor por tarea | Existe `execute`, sin prueba real | Validar y persistir sesión, costo y errores | P0 | VERIFIED |
| Tests de proyectos reales | Harness unittest sin red | Node y loopback | P0 | VERIFIED / INFERRED |
| Revisión y QA independientes | Revisor interno; `mate-qa` escribe casos | Sin paso de QA sobre la revisión final ni regla "autor ≠ aprobador" como dato | P0 | VERIFIED |
| Hallazgos como entidad | `Finding` en memoria y en eventos; en nativo, texto | No hay registro ni ciclo de vida: S1–S3 y el NUL de MateNotes quedaron sueltos | P0 | VERIFIED |
| Presupuestos | `RunLimits`, `tokenBudget` | Para externos solo tokens y turnos; sin presupuesto por tarea ni cuota | P1 | VERIFIED |
| Pausa por cuota y reanudación | `paused_usage_limit` | Falta fecha de reinicio persistida y reanudación ofrecida | P1 | VERIFIED |
| Repos existentes | Rechazados (`workspaceMode`) | Necesita Git, rama y diffs | P2 | VERIFIED |
| Paralelismo y backlog | No | Posterior al loop confiable | P2 | VERIFIED |

## Lo que la corrida de MateNotes enseña (VERIFIED)
- El primer `/mate-start` llegó vacío y el coordinador dedujo un requisito → el motor debe rechazar requisitos vacíos (`start` ya lo hace).
- Ningún paso de QA ocurrió → el workflow lo debe imponer.
- El revisor encontró F1 y F2 sin ejecutar nada → mantener la revisión de solo lectura.
- 75,6% de los tokens en el coordinador → sacar la coordinación del modelo.
