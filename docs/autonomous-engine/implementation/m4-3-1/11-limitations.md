# Limitaciones

- Sin integración con las ejecuciones actuales de la app.
- `ledger.invoke` sigue permitiendo invocar sin snapshot; M4.3.2 debe usar solo `Provenance.invoke`.
- Los agentes todavía no tienen un formato de respuesta para declarar decisiones.
- Sin purga de contenidos.
- La redacción es por patrones.
- El smoke por defecto no prueba arranque ni red; el resultado lo dice (`applicationStartupVerified: false`,
  `networkBindingVerified: false`). Productos que no usan `http.server` solo demuestran `MODULE_IMPORT` y no pasan G10.
