# Control y recuperación

`startRun, run, pauseRun, resumeRun, cancelRun, getRunStatus, getCurrentStep, getPendingTasks, getBlockedTasks,
recover, intervene, branch, disputeExpectation`.

- `condition` distingue PAUSE_REQUESTED de PAUSED, CANCEL_REQUESTED de CANCELLED e INTERRUPTED.
- `providerStillRunning`: se pidió cortar y el proveedor no lo confirmó. Mientras tanto no se invoca nada más.
- Un solo controlador por ejecución (arrendamiento de 15 s renovado). `recover()` solo toca las que nadie conduce.
- Tras un corte: lo abierto queda UNKNOWN, se reconcilia con el disco; una tarea cuyo developer se cortó después de
  escribir se da por hecha **solo si sus suites pasan**; si no, se construye de nuevo avisándole.
- Cuota → PAUSED con `resetsAt`; térmica → PAUSED; permiso o presupuesto → BLOCKED. Nada se reanuda solo.

**Límite:** pausar o cancelar no interrumpe una suite que está corriendo (tope 60 s por suite).
