# Privacidad y seguridad

## Corregido (cambio separado, en `execution.ts`, `checkpoints.ts`, `instructions.ts`)
| Política | Requisito e instrucciones en disco | Tras reiniciar |
|---|---|---|
| FULL_REDACTED | redactados | se usa el texto redactado |
| HASH_ONLY / DISABLED | marcador (más hash del requisito) | `resumeRun(id, { requirement })`; las instrucciones hay que darlas de nuevo |

El proceso que los recibió conserva el original en memoria. El análisis de validación se hace al crear, con el original.
La especificación del analista tampoco se guarda bajo esas políticas. Las respuestas reutilizables tampoco: tras un
reinicio se vuelve a preguntar.

Bajo DISABLED se guarda el hash del requisito, para no reanudar con otro texto.

## Lo que sigue en disco aunque la política no guarde prompts
Plan (criterios, títulos), hallazgos, decisiones, evidencia de review y QA, motivos de bloqueo, pasos del flujo,
checkpoints (código) y tests protegidos. Son derivados y pueden repetir palabras del requisito. Las ejecuciones creadas
antes de este cambio conservan su texto.

## Bloqueo de uso real
`startRun` y `run` rechazan todo proveedor que no sea simulado, incluidos los overrides por agente
(`REAL_PROVIDERS_DISABLED`). No hay opción para habilitarlo.

La copia de trabajo **no** es un sandbox. No se ampliaron permisos. El sandbox de tests no cambió.
