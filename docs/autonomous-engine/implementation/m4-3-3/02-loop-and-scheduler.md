# Bucle y scheduler

```mermaid
stateDiagram-v2
  [*] --> CREATED --> PLANNING --> READY --> RUNNING --> TESTING
  TESTING --> RUNNING: quedan tareas
  TESTING --> FIXING: falla
  FIXING --> TESTING
  TESTING --> REVIEWING --> QA --> VALIDATING --> COMPLETED
  REVIEWING --> FIXING
  QA --> FIXING
  VALIDATING --> FIXING
```
(PAUSED, BLOCKED, CANCELLED y FAILED se alcanzan desde los estados activos.)

- `next(id)` no escribe nada: con el mismo estado devuelve la misma acción.
- Ejecución secuencial. Entre las tareas listas: mayor `priority`, luego el orden del plan.
- Cada tarea entregada se testea antes de seguir; con tareas pendientes solo corren las suites cuyos criterios ya
  están construidos por completo.
- Cada intento tiene un id nuevo y estable (`dev:t2:0.0#1`). Una respuesta ya guardada se reutiliza tras un corte.
- Contra ciclos: reintentos por paso, rondas por problema, rondas globales sin mejora, presupuesto y un tope de pasos.
- Sin progreso posible: plan circular (rechazado), dependencias incumplidas, agente incompatible → BLOCKED con motivo.
