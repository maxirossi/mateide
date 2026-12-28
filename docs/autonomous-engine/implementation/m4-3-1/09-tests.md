# Tests

`npm run test:provenance` (22): deduplicación, inmutabilidad, registrado = enviado, integridad referencial, fallo del
proveedor, versionado, prompt / agente / configuración por separado, redacción, datos desconocidos, decisiones,
alcance de instrucciones, instrucciones sin poder sobre controles, aislamiento de ramas, consumo sin doble conteo
(incluida rama de rama), historial sin snapshots, migración, persistencia, borrado, smoke.

Cambiaron dos tests anteriores: el que afirmaba `APPLICATION_START` por defecto y la lista de versiones migradas.

Resultados en `results/`. Todo con proveedor simulado y reloj inyectado; ninguna inferencia.
