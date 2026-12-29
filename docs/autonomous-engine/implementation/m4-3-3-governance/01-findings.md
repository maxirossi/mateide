# Hallazgos del experimento 002 contra MateIDE

Evidencia relativa a `mate-monitor/artifacts/experiment-002/`. "E-n" = escenario n de `scripts/test-governance.mjs`.
"Resuelto" significa resuelto **en el motor gobernado**, no en el modo nativo con el que se hizo el experimento.

| # | Hallazgo | Evidencia | Causa raíz | Componente | Cambio | Test | Criterio de resolución | Estado |
|---|---|---|---|---|---|---|---|---|
| 1 | Evidencias sobrescritas | errors-and-corrections ERR-10, ERR-11 | ruta fija del reporter | evidence | publicación exclusiva por intento | E-1, E-2 | dos resultados homónimos conviven | resuelto para lo que publica el motor; un reporter dentro del workspace sigue pudiendo pisar su archivo |
| 2 | Resultados anteriores perdidos | ERR-10 "not recoverable" | ídem | evidence | cada ejecución de suite se sella | E-2, E-27, E-28 | lo anterior sigue legible | resuelto (mismo límite) |
| 3 | QA tardío | FINAL-REPORT, desvíos (REV-08) | el proceso no lo exigía | govern, workflow | QA por tarea antes de la siguiente | E-7, E-23 | no empieza t2 sin aprobar t1 | resuelto |
| 4 | Review omitido por incremento | REV-08; verificaba el coordinador | ídem | govern, workflow | review por tarea | E-7 | ídem | resuelto |
| 5 | Especialistas ausentes | agents.json expectedRolesWithoutDedicatedAgent | catálogos distintos | roster | 25 contratos, preflight | E-18 | no inicia si falta uno | resuelto en motor |
| 6 | Responsabilidades absorbidas | agents.json; mate-developer ×6 | ídem | roster | participación derivada de invocaciones | E-31, E-40 | FULL_TEAM no completa sin todos | resuelto en motor |
| 7 | Requisitos verificados sin evidencia por criterio | traceability.json statusMeaning, REV-07 | estado por requisito | trace | estado por criterio | E-16, E-17 | criterio sin prueba propia no es VERIFIED | resuelto |
| 8 | Checkpoints por script externo | checkpoints.json; scripts/experiment/checkpoint.py | el modo nativo no los tiene | checkpoints (previo) | ya integrados en el bucle | E-25, E-28 | rama y reanudación | resuelto antes de este hito (solo motor) |
| 9 | Docker compartido sin coordinación | execution-events "coordination" T04 | sin dueño | resources | locks con fencing | E-21 | un solo dueño | **parcial**: el bucle aún no pide locks de contenedores |
| 10 | Revisión condicional cerrada por el coordinador | final-review-2.md condiciones; FINAL-REPORT "(2)... sin nueva pasada" | la condición era texto | govern | condición pendiente hasta otra review | E-11 | solo un reviewer la cierra | resuelto |
| 11 | Consumo alto de contexto | metrics.json: cacheRead 54,8 M; coordinador 39 % | sesión coordinadora larga | workflow, context-builder | el coordinador es código; presupuesto por agente; duplicados | E-29, E-37 | medido contra un baseline | **no medido** |
| 12 | Reanudación dependiente de una persona | human-interventions.json `/mate-resume` | el estado dependía de la sesión | workflow (previo) | `recover()` | E-25 | sin repetir trabajo | **parcial**: reanudar sigue siendo una llamada explícita |
| 13 | Métricas corregidas tarde | final-review REV-10; metrics.json timeMethod | derivadas de transcripciones | ledger, trace | métricas desde registros; faltante = UNKNOWN | E-30 | nada estimado como medido | resuelto en motor |
| 14 | Riesgos aceptados sin política | FINAL-REPORT p.28; security-recheck | sin autoridad definida | workflow | `acceptRisk` solo persona | E-34 | ningún agente acepta riesgo | resuelto para criterios; hallazgos ya tenían `dismiss` humano |

CA-042.1 pedía "exactamente un mensaje"; requirements.md lo redujo a "como máximo una entrega". E-34 compara ambos
textos literales. La detección es léxica: un debilitamiento que nadie escriba no se ve.
