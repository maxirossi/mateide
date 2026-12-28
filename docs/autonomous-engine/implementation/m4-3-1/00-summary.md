# M4.3.1 — Execution Provenance & Decision Tracking

Base: `7aa3bb6`, acumulado con M4.1, M4.2 y M4.2.1. Sin commits.

| Estado | Qué |
|---|---|
| IMPLEMENTED | smoke `IN_PROCESS` por defecto con reporte explícito; almacenamiento por SHA-256; snapshot de invocación; versiones de agentes; registro de decisiones; alcance y precedencia de instrucciones; comparación de ramas; migración 8 |
| TESTED | `scripts/test-provenance.mjs` (22) y la suite completa (515 líneas `ok`), typecheck y build |
| INTEGRATED | versiones de agentes (`saveProfiles`, al iniciar el motor) y migración 8. **Nada más** |
| PENDING | que el executor llame a `Provenance.invoke` (M4.3.2); que los agentes declaren decisiones; UI |

**Las ejecuciones que hoy lanza la app no registran prompts ni snapshots.** Usan el motor anterior, que no pasa por
este código. Se leen y comparan como `UNKNOWN`.
