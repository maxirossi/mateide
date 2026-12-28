# M4.1 — Fundaciones: resumen

Fecha: 2026-12-28 · Base: `7aa3bb6` · Sin inferencias, sin subagentes, sin commits.

| Objetivo | Estado |
|---|---|
| Línea de base | documentada (01) |
| Spike de red | **UNSUPPORTED** en este equipo, demostrado (02) |
| Revisiones | `revision.ts` (03) |
| Persistencia | migración 5 (04) |
| Invocaciones | `ledger.ts` (05) |
| Hallazgos | `findings.ts` (06) |
| Contratos | `contracts.ts` (05, 06) |
| Tests | 428 → 451, todos pasan; typecheck y build OK (07) |

**Importante:** estos módulos todavía **no están conectados al motor**. `Engine` no registra revisiones, invocaciones ni hallazgos; eso llega con el executor en M4.3. Lo único que cambia en la app en ejecución es la migración de `ai.sqlite` y que `recover()` marca `UNKNOWN` las invocaciones abiertas (hoy no hay ninguna).

## Archivos
| Archivo | Cambio |
|---|---|
| `src/autonomous/revision.ts` | nuevo |
| `src/autonomous/ledger.ts` | nuevo: revisiones, invocaciones, resultados, gates |
| `src/autonomous/findings.ts` | nuevo |
| `src/autonomous/contracts.ts` | nuevo |
| `src/autonomous/store.ts` | migración 5, respaldo con WAL, `recover` |
| `scripts/test-foundations.mjs` | nuevo, 23 tests |
| `scripts/spike-sandbox-net.mjs` | nuevo, prueba de concepto |
| `package.json` | script `test:foundations` dentro de `npm test` |

Sin dependencias nuevas. Billing, Ollama, terminal nativa, motor y UI sin cambios de código.
