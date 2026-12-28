# Verificación de hallazgos

Tabla `ai_finding_tests`: `findingId, suiteId, suiteIdentity, testCaseId, failedResultId, failedRevision, passedResultId, passedRevision`.

- Hallazgo de test: solo lo cierra **su** suite (y su caso), con la misma identidad, en la revisión actual. La identidad incluye nivel, ejecutor y, en suites protegidas, el contenido del archivo.
- Hallazgo sin test: solo lo cierra una revisión independiente que lo nombre `RESOLVED` con evidencia en un archivo de esa revisión. `STILL_PRESENT` lo reabre; omitido o `INCONCLUSIVE` lo deja abierto y la ejecución sigue en `REVIEWING`.

**Límite:** en suites del desarrollador no se controla el contenido del test; podría debilitarlo y pasar. La suite protegida del mismo criterio es la defensa.
