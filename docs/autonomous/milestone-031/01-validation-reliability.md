# Milestone 0.3.1 — Confiabilidad de la validación

## Problema

Una prueba generada por un modelo puede estar mal. Si exige "Fifteen" para `10 + 5`, el motor corrige un programa correcto. Si espera el mismo valor equivocado que produce el código (`add(2, 3) == -1`), aprueba un programa incorrecto.

## Jerarquía de fuentes de verdad

1. El pedido original. 2. La suite de aceptación congelada (fuera del motor). 3. Resultados computables. 4. Evidencia de ejecución en el sandbox. 5. Opiniones de agentes.

## Qué hace el motor

| Situación | Decisión |
|---|---|
| Valor computable equivocado (aunque la prueba pase) | Se reemplaza por el calculado |
| El pedido establece el valor | El error es del código |
| Falla y nada respalda el valor | Se consulta a Mate Validator |
| Validador: la prueba está mal (confianza ≥ 0,7) | QA reescribe ese caso una vez; no se acepta copiar la salida observada |
| Validador: el código está mal (confianza ≥ 0,7) | Corrección |
| Validador sin conclusión | Requisito `unresolved`: la corrida no se declara completa |
| Reviewer rechaza algo que pasa las pruebas | Texto que el pedido no menciona: se descarta. Si no, decide la misma regla |
| Caso que no afirma nada (`a == a`, `isinstance`) | Respuesta de QA rechazada |

El validador es de solo lectura: puede lograr que se reescriba una prueba o que se intente una corrección, nunca una aprobación. Las pruebas independientes de aceptación no se tocan. Toda reescritura queda en `test.regenerated` (original, motivo, reemplazo, autor).

También: clasificación del fallo (`failure.classified`), estado previo registrado antes de cada corrección, restauración si bajan requisitos o pruebas, y aislamiento entre casos (archivos y módulos vuelven al estado inicial, solo en la copia descartable).

## Límites conocidos

- Solo las operaciones aritméticas elementales son computables; el resto depende del pedido o del validador, que es otro modelo pequeño.
- Ser estrictos puede producir falsos negativos (`unresolved` sobre código correcto).
- Las secciones sin comportamiento observable de una aplicación web se prueban solo con chequeos estáticos.

## Verificación

`npm run test:validation`: los diez escenarios de errores de agentes, con modelo simulado y sandbox real. Las mediciones con modelos reales van en `artifacts/autonomous-experiment/04b-validation-031/`.
