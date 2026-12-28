# Validación incremental

Cada parte se valida y corrige antes de construir encima. Cada fase guarda un checkpoint y emite `phase.passed`.

| Fase pedida | Cómo quedó |
|---|---|
| 1 base de datos | sintaxis, imports e importación del módulo en el sandbox (no verifica el esquema) |
| 2 arranque del backend | imports y arranque |
| 3 y 4 endpoints | juntas: el backend es un archivo; se sondean todas las rutas |
| 5 HTML | la página se sirve y tiene los ids del contrato |
| 6 JavaScript | sintaxis, DOM y rutas |
| 7 integración | todos los gates y las pruebas de API |
| 8 extremo a extremo | validación final; la aceptación independiente queda fuera del motor |

Una fase que no pasa bloquea la corrida.
