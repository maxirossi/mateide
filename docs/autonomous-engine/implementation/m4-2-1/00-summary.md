# M4.2.1 — Endurecimiento de gates e intervención humana

Base acumulada: `7aa3bb6`. Sin inferencias, subagentes ni commits.

## Estado
| Punto | IMPLEMENTED | TESTED | INTEGRATED | PENDING |
|---|---|---|---|---|
| M42-01 evidencia | sí | sí | no | que QA reciba el formato de `testRef` |
| M42-02 hallazgo↔test | sí | sí | no | — |
| M42-03 veredicto por hallazgo | sí | sí | no | pasar los hallazgos abiertos al revisor |
| M42-04 tiempos | sí | sí (reloj inyectado) | no | latido periódico |
| M42-05 niveles de smoke | sí | sí (sandbox real) | no | niveles con aplicación iniciada |
| M42-06 intervención | contratos, persistencia, operaciones | sí | no | UI, comparación, ejecución de ramas |
| M42-07 adversariales | sí | 22 tests | — | — |

**INTEGRATED = no** en todos: el motor que usa la app no llama a estos módulos (es M4.3). Lo único integrado sigue siendo lo anterior: capacidades en los prompts, y la migración 7 y la transacción reentrante en `store.ts`.

## Cambios
`gatePolicy.ts`, `execution.ts`, `findings.ts`, `ledger.ts`, `testing.ts`, `contracts.ts`, `capabilities.ts`, `store.ts` (migración 7, `tx` reentrante), `checkpoints.ts` (nuevo), `scripts/test-hardening.mjs` (nuevo).
