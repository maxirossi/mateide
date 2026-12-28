# Contrato de validación

`UNIT, INTEGRATION_IN_PROCESS, INTEGRATION_HTTP, E2E, APPLICATION_START` × `REQUIRED, OPTIONAL, NOT_REQUIRED, UNKNOWN`.

Peso: corrección de la persona > lo que dice el requisito > propuesta del planner.

- El planner puede pedir más, nunca menos de lo que pide el requisito.
- Contradicción, mención dudosa o propuesta que choca con el texto → la ejecución queda BLOCKED
  (`VALIDATION_UNRESOLVED`) hasta que la persona lo corrija.
- REQUIRED que el sandbox no puede correr → BLOCKED. REQUIRED sin suite obligatoria de ese nivel → plan inválido.
- El smoke exigido es el mayor entre el elegido al crear la ejecución y el que implica el contrato.
- `UNKNOWN` sin ninguna mención no bloquea.

## Límite
El texto sigue leyéndose con reglas, ahora por cláusula y con negaciones, opcionalidad y dudas. Una formulación no
prevista puede leerse mal o no detectarse. Por eso el contrato es visible y corregible; no hay UI para hacerlo todavía.
