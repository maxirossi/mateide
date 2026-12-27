# 08 · Token tracking y métricas

**[V]** verificado · **[H]** hipótesis · **[P]** propuesta.

## Fuentes

| | Ollama | Claude Code |
|---|---|---|
| Origen | Último fragmento de `/api/chat` | `usage` en transcripts (`src/main/usage.ts`) **[V]** |
| Entrada / salida | `prompt_eval_count` / `eval_count` | `input_tokens` / `output_tokens` |
| Caché | No en 0.18.3 | `cache_read`, `cache_creation` |
| Thinking | No separado | `thinking_tokens` |
| Duraciones | Sí, en ns | No **[V]** |
| Deduplicación | `request_id` propio | `message.id` |

## Cuatro magnitudes que no se mezclan

1. **Procesados (acumulado):** suma de entrada y salida de cada request. El historial se vuelve a contar en cada turno; es correcto como consumo, no como tamaño.
2. **En contexto:** lo que ocupa la conversación ahora. En Claude: `input + cache_read + cache_creation` de la última respuesta **[V]** (`observe/reduce.ts`). En Ollama: entrada + salida de la última respuesta.
3. **Estimados:** antes de enviar y durante el streaming.
4. **Reportados:** los del proveedor. Reemplazan a la estimación.

Cada registro lleva `source = reported | estimated`. Ausente = `NULL` = "No disponible", nunca 0.

**Riesgo específico de 0.18.3 [H]:** `prompt_eval_count` podría contar solo lo no cacheado. Entonces "en contexto" y "procesados" quedarían por debajo. Hay que probarlo en la fase 0 con dos turnos seguidos. Si se confirma, en esa versión el contexto se muestra como estimación.

## Streaming y reconciliación

- No llegan contadores parciales. Durante el stream se muestra una estimación (caracteres / 4, calibrada por modelo con respuestas anteriores), con el signo `≈`.
- Con `done: true` se reemplaza por el valor real y se actualiza el factor de calibración.
- Si se cancela o se corta, no hay métricas: se guarda la estimación marcada como tal.
- Tiempo al primer token: lo mide MateIDE e incluye la carga del modelo; se muestra `load_duration` aparte.
- Tokens/s = `eval_count / eval_duration`.
- El número de fragmentos no equivale a tokens.

## Modelo unificado

Una fila por **request al modelo** (tabla `usage` de [13](13-persistence.md)). Tokens por mensaje, conversación, agente, proyecto, modelo, proveedor, día y mes salen de `GROUP BY`. Porcentaje de contexto = en contexto / `num_ctx` enviado. Contexto disponible = `num_ctx` − en contexto.

Claude no se copia a la tabla: se lee como hoy y se une al consultar.

## No contar dos veces

- Herramientas: el resultado de una tool entra como entrada del request siguiente; se cuenta solo ahí.
- Subagentes: cada request se registra una vez con su `run_id` y `parent_run_id`. El total del padre es una consulta sobre el árbol, no una fila.
- Claude Code + Ollama: la sesión ya está en los transcripts; no se registra además por la vía nativa. Hay que guardar qué sesiones se lanzaron contra Ollama para etiquetar el proveedor.
- **[V]** Hoy `claude.ts:104-111`, `:163-169`, `:413-416` suman por línea sin deduplicar, a diferencia de `usage.ts`. Probablemente Flujos sobrecuenta. Corregirlo antes de unificar.
- **[V]** La ventana se adivina en 200k/1M (`Terminal.tsx:231`); con modelos locales es incorrecto.

## Costos

| Concepto | Decisión |
|---|---|
| Costo de API de Ollama local | 0, rotulado "sin costo de API" (no "gratis": hay costo operativo) |
| Costo real de API | Solo si un proveedor lo entrega. Claude con suscripción no tiene costo por token |
| Costo equivalente | Opcional, con tabla de precios editable, fechada y rotulada "estimado" |
| Ahorro | Derivado del anterior; un modelo local no es equivalente en calidad, hay que decirlo. Fuera del MVP |
| Energía | No viable: no hay medición confiable de consumo. No se muestra |
