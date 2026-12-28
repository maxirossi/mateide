# Comparación

`compareExecutions(controller, a, b)` devuelve revisiones y archivos, y diferencias por `agente:tarea` de versión de
agente, prompt efectivo, system prompt, plantilla, modelo y configuración; además decisiones, intervenciones,
hallazgos (por huella), tests (último resultado por suite en el HEAD) y consumo.

**Consumo:** `inherited` es la intersección de las invocaciones visibles para ambas; `a` y `b` son lo que solo ve cada
una. Cada invocación cae en un solo grupo. `unknownUsage` y `unknownDuration` cuentan las que no informaron: no se
suman como cero en silencio.

Una invocación abierta al tomar el checkpoint cuenta como heredada, con su consumo completo.
Comparar muestra qué fue distinto, no cuál diferencia causó el resultado.
