# Quality gates (PROPOSED)

Se evalúan en `VALIDATING`, todos sobre `headRevision`, por una función pura `evaluate(evidencia) -> {passed, missing[]}`.

| Gate | Pasa si | Evidencia | Hoy |
|---|---|---|---|
| G1 Requisitos | cada criterio tiene verificación `passed` o aceptación humana | matriz | parcial (`contract.ts`) |
| G2 Build/sintaxis | sin errores | comando | Python (`gates.ts`) |
| G3 Tests | total > 0, 0 fallos, ejecutados por el motor | `TestResult` | sí |
| G4 Integridad de tests | no bajan cantidad ni aserciones, no suben omitidos sin justificación | comparación con la base | parcial (`qaSha`) |
| G5 Revisión | agente distinto de los autores, sin bloqueantes | `ReviewResult` | parcial |
| G6 QA | casos de cada criterio ejecutados | `QAResult` | no |
| G7 Hallazgos | ningún bloqueante abierto; el resto queda listado | registro | no |
| G8 Alcance | solo archivos de las tareas; sin secretos ni dependencias nuevas no aprobadas | diff + `audit/code.ts` | no |
| G9 Presupuesto | dentro de límites | contadores | parcial |

Resultado: `COMPLETED` si pasan todos; con pendientes no bloqueantes, `COMPLETED` con la lista visible. Un criterio solo `human` deja la ejecución en `BLOCKED(acceptance)`.

Límite honesto: los gates prueban lo que se ejecutó, no que el software sea correcto. **VERIFIED** (`08-known-limitations`): ya hubo una ejecución "completada" con punto de entrada vacío.

## Aprobado en revisión (M4.1)
Se ajustan G1, G3–G7 y G9 y se agrega **G10 — Functional smoke test**: el producto arranca y completa un recorrido básico. Detalle en `implementation/m4-1/09-next-steps.md`.
