# Instrucciones humanas

| Alcance | Llega a |
|---|---|
| CURRENT_TASK | invocaciones de esa tarea en esa ejecución |
| CURRENT_PHASE | invocaciones mientras la ejecución está en la fase en que se dio |
| REMAINING_EXECUTION | el resto de esa ejecución |
| BRANCH | esa ejecución y las ramas que nazcan **después** de la instrucción |

Por defecto: `CURRENT_TASK` si se indica tarea, si no `REMAINING_EXECUTION`. La instrucción de un fork es `BRANCH`.
Se incorporan PAUSE, RESUME, RETRY, REPLAN, REJECT y FORK con texto; APPROVE y OVERRIDE justifican un juicio y no son
órdenes. Máximo 8000 caracteres: lo que excede se rechaza, no se corta.

**Precedencia:** política del motor > requisitos originales > instrucciones humanas (la más reciente primero) >
decisiones técnicas. Cambiar un requisito exige una ejecución nueva: el contrato contra el que se valida no se mueve.

Las instrucciones son solo texto para el modelo. Sandbox, permisos, evidencia y gates no las leen. El orden de
precedencia dentro del prompt es un pedido al modelo; lo que garantiza la seguridad son los controles del motor.

`ai_invocation_interventions` registra cuáles entraron en cada prompt.
