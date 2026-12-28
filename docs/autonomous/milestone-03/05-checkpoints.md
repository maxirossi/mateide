# 05 — Puntos de control y regresiones

Tabla `ai_checkpoints`: se guarda el contenido de los archivos de la corrida cada vez que el proyecto queda al menos tan bien como su mejor estado (puntaje por requisitos, sintaxis y pruebas). No depende de Git y no usa `git reset`.

- **Regresión:** más errores de sintaxis o menos requisitos aprobados. Se restaura la mejor versión, se registra `checkpoint.restored` y el intento queda en la memoria como "empeoró".
- **Restauración manual** (`Restaurar punto de control`): solo si ningún archivo cambió desde que terminó la corrida, para no pisar cambios de la persona.
- No se borran archivos.
