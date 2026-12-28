# Decisiones de arquitectura (PROPOSED)

| ADR | Decisión | Alternativa | Consecuencia | Revisar si |
|---|---|---|---|---|
| 1 | Generalizar el motor existente | motor nuevo | refactor gradual de 2.223 líneas | el refactor cuesta más que reescribir |
| 2 | El orquestador es código | orquestador LLM | menos flexible, verificable y barato | tareas que no encajan en el workflow |
| 3 | Una invocación `claude -p` por tarea | sesión larga; SDK; agent teams | control total; menos caché | `--bare` pasa a defecto o cambian los términos |
| 4 | Los agentes no tienen Bash | Bash con permisos | el motor necesita saber correr cada stack | stacks que exijan más |
| 5 | Revisión = hash propio del árbol | commits de Git | funciona sin Git | repos existentes |
| 6 | Workflow como datos mínimos en TS | DSL/YAML, editor | simple | aparecen 3+ workflows |
| 7 | Terminal nativa como modo manual observado | quitarla | dos caminos, uno sin garantías | `-p` queda estable |
| 8 | Sin proveedor de pago ni fallback | fallback automático | se pausa en vez de gastar | cambia tu regla |
| 9 | Sin dependencias nuevas de validación | zod/ajv | validador propio limitado | esquemas complejos |
