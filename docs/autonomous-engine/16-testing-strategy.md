# Estrategia de tests (PROPOSED)

| Nivel | Qué | Cómo |
|---|---|---|
| Máquina de estados | todas las transiciones, válidas e inválidas | tabla exhaustiva |
| Gates | cada gate con evidencia faltante, vieja o falsa | función pura |
| Adaptador | stream, errores, cuota, cancelación, JSON ausente | `fixtures/fake-claude.mjs` |
| Motor | ciclo completo con proveedor guionado | como `test-autonomous.mjs` |
| Recuperación | matar en cada estado y reanudar | SQLite temporal |
| Adversarial | agente que dice haber terminado, borra tests, escribe fuera, inyecta instrucciones | guiones hostiles |
| Sandbox | red, escape, límites | Linux real |
| Real | un proyecto chico y MateNotes | manual, con aprobación |

Criterio del MVP: ningún guion adversarial llega a `COMPLETED`. Los 428 tests actuales siguen en verde en cada paso.
