# Tiempos

`timing(id)` → `elapsedMs, activeMs, pausedMs, blockedMs, providerMs, testingMs`, a partir de intervalos en `ai_intervals`. El presupuesto usa `activeMs`. Reloj inyectable.

Tras un cierre inesperado, lo activo se cuenta hasta la última señal de vida (`last_seen_ms`) y el resto como pausa. **Límite:** sin latidos periódicos (tarea del executor) se cuenta de menos una llamada larga interrumpida; una suspensión del equipo con la app abierta cuenta como activa. `providerMs` y `testingMs` son parte de `activeMs`, no se suman.
