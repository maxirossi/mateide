# Tests

`npm run test:foundations` — 23 tests, carpetas y bases temporales, proveedor simulado.

| Pedido | Cubierto |
|---|---|
| hash determinista, contenido, nombre, eliminación | sí |
| vacíos, binarios, Unicode, enlaces, exclusiones | sí |
| bases anteriores, repetición, rollback | sí |
| invocaciones persistentes e interrumpidas | sí |
| deduplicación, reaparición, transiciones inválidas | sí |
| evidencia ausente o de otra revisión, autoaprobación | sí |
| aislamiento de red | la regla de aceptación; el spike se corre aparte |

`npm test` completo: 451 líneas `ok`, salida 0 (antes 428). No se modificó ningún test existente. Typecheck y build en 0.
