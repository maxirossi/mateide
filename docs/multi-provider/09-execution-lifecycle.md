# Ciclo de una ejecución

1. `start`: valida carpeta, proveedor y autorización, y fija proveedor y modelo.
2. Comprueba cada proveedor que se va a usar.
3. Planner (y Architect en web) → tareas → Developer o especialista → validaciones de MateIDE → QA, Debugger,
   Validator → Reviewer → final.
4. Cortes: límites de llamadas, tokens, tiempo, falta de progreso, `rate_limited`, `thermal_critical`, cancelación.

Térmica: aviso a 78 °C, menos hilos a 83, pausa a 87 (solo local) y **corte a 90 °C** en cualquier momento de la
ejecución. Se relee cada segundo. Después del corte no arranca otra inferencia hasta reiniciar MateIDE. Sin sensor, el
experimento por script no arranca; una ejecución en la app sin sensor corre sin protección.

## Límite del plan

La ejecución queda en `paused_usage_limit` (en pantalla `PAUSED_USAGE_LIMIT`): no se delega más, se conservan archivos,
tareas y resultados, y se registra el último agente. No cambia de proveedor ni habilita cobro. **Reanudar** continúa; si
la política de facturación la rechaza, sigue pausada.
