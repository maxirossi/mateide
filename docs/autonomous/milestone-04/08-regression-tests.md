# Tests de regresión

`npm run test:adaptive` (`scripts/test-adaptive.mjs`): modelo simulado, sandbox y servidores reales.

1. Recurso negado por el sandbox → `environment_error`, 0 correcciones.
2. Elemento HTML inexistente → la causa es `index.html`.
3. Mismo error sin mejora → cambio de estrategia y parada.
4. Rutas incompatibles → integración rechazada con evidencia.
5. Módulo sin importar → detectado antes de arrancar el servidor.
6. Cambios sin mejora → el contador se conserva.
7. El Debugger señala otro archivo → se evalúa y entra en la tarea.
8. Temperaturas simuladas → menos carga, pausa y parada.

Los tests encontraron dos errores propios antes de cerrar: llamadas `fetch` con opciones que se salteaban y el import faltante que solo se veía si el módulo existía como archivo.

Cambiaron las expectativas de tests existentes donde una corrida sin avance ahora termina `blocked` en lugar de `failed`. `npm test`, typecheck y build pasan.
