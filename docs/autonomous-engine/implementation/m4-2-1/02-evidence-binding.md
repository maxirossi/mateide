# Evidencia ligada

- Cada resultado, revisión y QA lleva `executionId` y `revisionId`; `evaluateGates` rechaza lo ajeno y lo contradictorio.
- Cada criterio de test exige su propia suite protegida obligatoria (también al aceptar el plan).
- `testRef` = `suite` o `suite::caso`. Debe existir en el plan y en el resultado, cubrir el criterio y coincidir con lo que pasó. Cada criterio necesita al menos un caso respaldado por una suite protegida aprobada.
- El revisor debe pronunciarse sobre cada criterio obligatorio no humano. Lo que declara un agente solo puede restar.

El informe de casos por suite está limitado en tamaño: los casos que no entran no se pueden referenciar (fallan primero en la lista).
