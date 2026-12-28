# Niveles y resultados

| Nivel | Aquí |
|---|---|
| `UNIT` | sí |
| `INTEGRATION_IN_PROCESS` | sí |
| `INTEGRATION_HTTP` | no (sin sockets) |
| `E2E` | no |

Ejecutor: solo `unittest`; Node no está disponible en el sandbox.

Resultados: `PASSED`, `FAILED`, `NOT_RUN` (vacía u omitidos), `UNSUPPORTED_ENVIRONMENT`. Solo el primero cuenta.

Un test que intenta abrir un socket, aunque capture el error, queda como no soportado y no suma aprobados. Obligatorio: la ejecución queda `BLOCKED` con la suite y el motivo.

Para HTTP: `tests/inprocess_http.py` (`INPROCESS_HTTP`), que entrega al handler una conexión en memoria. El motor actual todavía no escribe ese archivo en los proyectos; eso es del executor.
