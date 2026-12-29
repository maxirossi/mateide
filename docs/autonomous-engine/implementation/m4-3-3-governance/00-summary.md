# M4.3.3 — Reliability, Governance & Quality Enforcement

## Lo primero que hay que saber
- El repositorio ya tenía un M4.3.3 (commit 4cbfe6a) con el bucle autónomo. Esto lo **extiende**; no lo reemplaza.
- La app no usa el bucle y los proveedores reales están bloqueados en él. **Nada está REAL_PROVIDER_VERIFIED.**
- MateMonitor se construyó con el modo nativo (`/mate-start`), no con este motor. **Ninguno de estos controles afecta
  todavía a ese modo.**
- Todo lo nuevo está detrás de `config.governance` (apagado por defecto).
- La migración 11 sí la aplica la app al abrir su `ai.sqlite` (agrega tablas, deja `ai.sqlite.pre-migration`; una
  versión anterior de la app ya no lo abrirá).
- Código, tests y rúbrica son del mismo autor y no hubo revisión independiente de esta entrega.

## Estado por capacidad

"INTEGRATED" = conectado al bucle headless y ejercitado ahí con agentes simulados.

| Capacidad | DESIGNED | IMPLEMENTED | TESTED | INTEGRATED | Estado restante |
|---|---|---|---|---|---|
| Roster, contratos y preflight | sí | sí | sí | sí | unificar con modo nativo: PENDING |
| MINIMAL / FULL_TEAM | sí | sí | sí | sí | REAL_PROVIDER_VERIFIED: PENDING |
| ADAPTIVE_TEAM | sí | núcleo + extras elegidos | parcial (preflight) | sí | selección automática: PENDING |
| Evidence store | sí | sí | sí | resultados, tests y trazabilidad | prompts y checkpoints: PENDING |
| Locks: archivos y entorno de test | sí | sí | sí | sí | — |
| Locks: puertos, contenedores, redes, volúmenes, DB | sí | sí | sí | **no** | nadie los pide todavía |
| Review y QA por incremento | sí | sí | sí | sí | — |
| Aprobación condicional, invalidación por candidato | sí | sí | sí | sí | — |
| Trazabilidad por criterio | sí | sí | sí | sí | — |
| Garantía más débil que el requisito | sí | léxico | sí | sí | detección semántica: PENDING |
| Corrección y sin-progreso | previo + incrementos | sí | sí | sí | replanificar solo: PENDING |
| Checkpoints, pausa, rama, intervención | previo | sí | sí | sí | pauseTask, cancelTask: PENDING |
| Contexto: presupuesto, duplicados, omitidos | sí | sí | parcial | sí | resúmenes y pedido de más contexto: PENDING |
| Métricas | sí | sí | sí | sí | costo: UNKNOWN |
| Scoring | sí | sí | sí | benchmark | 3 dimensiones sin medir |
| UI en la app | no | no | no | no | PENDING |

## Antes y después

| | Antes (4cbfe6a) | Ahora, con `governance` |
|---|---|---|
| Review y QA | al final | por tarea y al final |
| Especialistas | 10 roles de motor | 25 responsabilidades; participación verificada |
| Evidencia de tests | filas por revisión | además archivos sellados por ejecución, cadena de hashes |
| Recursos compartidos | un lease por ejecución | locks con fencing (archivos, entorno de test) |
| Requisito verificado | 10 gates | gates + estado por criterio |
| Riesgo aceptado | aprobación de criterios humanos | además `acceptRisk` solo por persona, visible como ACCEPTED_RISK |
| Puntuación | no había | 10 dimensiones, rúbrica con hash |
| Tests | 36 del bucle | 36 + 40 |
