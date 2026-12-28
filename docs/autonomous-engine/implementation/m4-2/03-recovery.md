# Recuperación

- Estado y evento se escriben en una transacción antes de actuar.
- Al arrancar, `recover()`: invocaciones abiertas → `UNKNOWN`; ejecuciones activas → `PAUSED` (`interrupted`).
- `resume()`: compara el disco con la última revisión; reconcilia las `UNKNOWN`; si hubo cambios va a `TESTING`. No repite trabajo.
- `usage_limit` guarda `resets_at`; reanudar es manual.
- El bucle del motor no recupera ni reanuda estas ejecuciones.
