# Tests

| Suite | Cantidad |
|---|---|
| `test:foundations` | 23 |
| `test:execution` | 20 |
| `test:hardening` | 22 |
| `npm test` completo | salida 0 (ver `results/`) |

Cambios a tests anteriores, por contratos más estrictos: verificación por test ligado (antes bastaba el mismo comando); contrato de smoke `IN_PROCESS` explícito; `testRef` real; veredicto explícito por hallazgo; evidencia de gates con ejecución y revisión; versiones de migración 1–6.

Migración: bases 1–6 → 7, conservan ejecuciones y dejan respaldo. No se probó sobre la base real.
