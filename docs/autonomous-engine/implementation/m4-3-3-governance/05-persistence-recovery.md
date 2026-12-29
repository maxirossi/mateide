# Persistencia y recuperación

- Migración 11: `ai_evidence` (solo inserción), `ai_resource_locks`, `ai_resource_fence`. Los incrementos, consultas,
  debilitamientos y riesgos aceptados son filas de `ai_workflow_steps`.
- Archivos: `<root>/runs/<run>/branches/<rama>/tasks/<tarea>/attempts/<intento>/<categoría>/<id>-<nombre>`.
- Escritura: temporal exclusivo, fsync, `link`, borrado del temporal, registro. Un corte deja un archivo sin registro:
  `recover()` lo mueve a `quarantine/`, nunca lo borra.

| Situación | Procedimiento |
|---|---|
| Proceso reiniciado | `loop.recover()` y luego `loop.resumeRun(id)` |
| Cuota o temperatura | queda PAUSED; `resumeRun` |
| Lock vencido | se libera en el siguiente `acquire`; el dueño anterior queda fuera por fencing |
| Integridad rota | la ejecución queda BLOCKED; restaurar el archivo desde una copia o investigar; no hay reparación automática |
| Volver a 10 | restaurar `ai.sqlite.pre-migration` (pierde lo posterior) |

Se recupera: base, checkpoints de archivos, evidencia. No se recupera: procesos, contenedores, bases de datos del
producto ni nada externo; se reconstruyen.
