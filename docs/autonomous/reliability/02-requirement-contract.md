# 02 · Contrato de requisitos

Código: `src/autonomous/contract.ts`.

El contrato se deriva del prompt **por código**, antes de llamar a cualquier agente, y se guarda una sola vez en `ai_contracts`. Un trigger de SQLite rechaza cualquier `UPDATE`. El prompt original se conserva completo.

Cada requisito tiene `id`, `description`, `category`, `priority`, `expectedArtifacts`, `validationStrategy`, `acceptanceCriteria` y `source`. El estado (`status`) y la evidencia (`validationEvidence`) se guardan aparte, en `ai_progress`, y solo los escribe el validador.

## Cómo se arma

- Cada oración del prompt queda cubierta por al menos un requisito (`coverageGaps` debe dar vacío; si no, la corrida falla antes de desarrollar).
- «Implement addition, subtraction, multiplication and division» se separa en cuatro requisitos (también en español).
- Categorías: `behaviour`, `error_handling`, `cli`, `documentation`, `usage_docs`, `constraint` (biblioteca estándar) y `artifact` (archivos nombrados).

Para el pedido de la calculadora salen 10 requisitos: CLI, solo stdlib, suma, resta, multiplicación, división, división por cero, `calculator.py`, README propio y cómo ejecutarlo.

## Quién puede tocarlo

Nadie. El planner organiza tareas pero sus criterios no deciden nada; el developer no ve un canal para modificarlo; QA no puede marcar un requisito como aprobado (solo lo hace un test ejecutado); el reviewer puede pedir correcciones, nunca eximir.

## Límites

La separación es heurística, en inglés y español. Un requisito redactado de forma rara queda como un único requisito `behaviour` con la oración entera: no se pierde, pero su test es tan bueno como lo que QA entienda de la oración. No hay una segunda revisión de cobertura hecha por un modelo.
