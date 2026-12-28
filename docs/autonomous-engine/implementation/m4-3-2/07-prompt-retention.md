# Retención y privacidad

Por proyecto (`Retention.set`): `FULL_REDACTED` (por defecto), `HASH_ONLY`, `DISABLED`; `maxAgeDays` opcional. La
política aplicada queda en cada snapshot.

Siguen la política: prompt efectivo, system prompt, plantilla, respuesta, política de validación, contrato compartido,
texto de las instrucciones dentro del manifiesto, mensajes de error del proveedor y resultado estructurado.

- `expire(workspace)`: quita el texto de lo más viejo que el límite; quedan hashes e historial.
- `forget(ejecución)`: lo mismo para una ejecución.
- `deleteExecution(ejecución)`: borra registros, contenidos que nadie más usa y sus copias de trabajo. Con ramas, se niega.
- Lo compartido con algo que queda se conserva. `secure_delete` y checkpoint del WAL para no dejar bytes en el archivo.
- **Nada llama a `expire` solo todavía.**

## Lo que la política NO cubre
Se guardan siempre, porque son el registro del trabajo y no copias del prompt:
- **el requisito tal como lo escribiste (`ai_runs.prompt`), sin redactar**;
- instrucciones humanas, decisiones y hallazgos (redactados);
- la evidencia de review y QA, que puede citar líneas de código (redactada);
- definiciones de agentes, herramientas y permisos; contenido de checkpoints.

Las copias `ai.sqlite.pre-migration*` y las copias de trabajo fallidas tampoco se purgan solas.

La redacción es por patrones: un secreto con otra forma se guarda. Con `HASH_ONLY`, el hash se calcula sobre el texto
original.
