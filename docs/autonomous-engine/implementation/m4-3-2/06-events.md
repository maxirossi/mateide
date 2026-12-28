# Eventos

Se guardan en `ai_run_events` con `attemptId = invocationId`, en orden por `seq`.

`invocation.started`, `context.prepared`, `prompt.prepared`, `provider.started`, `provider.progress`, `tool.started`,
`tool.completed`, `artifact.changed`, `usage.updated`, `decision.recorded`, `invocation.completed|failed|cancelled|
rate_limited|unknown`.

- Ningún evento lleva texto del prompt ni de la respuesta: `provider.progress` solo lleva su longitud.
- `usage.updated.source`: `observed` (lo informó el proveedor) o `unknown`, con la estimación de entrada aparte.
- `prompt.prepared.estimatedTokens` es estimado.
- Un rechazo previo no emite eventos.
- `artifact.changed` sale de comparar archivos, no de lo que diga el agente.
