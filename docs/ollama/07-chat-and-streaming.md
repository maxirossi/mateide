# 07 · Chat nativo y streaming

**[P]** salvo lo marcado **[V]**.

## Reutilización de UI

**[V]** Existen `src/renderer/Assistant.tsx` (lista de conversaciones, envío, detener, borrar), `Markdown.tsx` (sin HTML crudo, botón de copiar), `CodeView.tsx` (highlight.js) y el contrato `AssistantEvent` (`src/shared.ts:286`).

**[P]** Extraer de `Assistant.tsx` un componente de conversación presentacional que use tanto el Asistente actual como el chat local. El Asistente de Claude conserva su backend.

## Flujo

```mermaid
sequenceDiagram
  participant R as Renderer
  participant M as AI service
  participant O as Ollama
  R->>M: ai:send(conversationId, text, attachments)
  M->>M: guardar mensaje, armar contexto
  M->>O: POST /api/chat (stream, num_ctx)
  loop NDJSON
    O-->>M: message
    M-->>R: ai:event text (lotes ~16 ms)
  end
  alt done: true
    O-->>M: métricas
    M->>M: guardar respuesta y usage
    M-->>R: ai:event done
  else Stop
    R->>M: ai:stop(runId)
    M->>O: abort
    M->>M: guardar parcial, status stopped
  else corte sin done
    M-->>R: ai:event error incomplete-stream
  end
```

Parser: acumular por líneas (un chunk puede partir un JSON), manejar `{"error"}` a mitad de stream y limitar el tamaño de línea y de respuesta.

## Funciones

| Función | Diseño | Fase |
|---|---|---|
| Selector de proveedor y modelo | Encabezado de la conversación; proveedor y modelo quedan guardados por mensaje | 3 |
| Conversaciones múltiples y por workspace | Tabla `conversation` con `workspace` | 3 |
| Streaming, Markdown, resaltado, copiar | Componentes actuales | 3 |
| Stop, regenerar, editar anterior | Editar o regenerar crea una rama (`parent_id`), no borra | 3 |
| Limpiar, exportar | Exportar a Markdown con diálogo nativo | 3 |
| System prompt propio | Por conversación y por agente | 3 |
| Contexto del proyecto, adjuntos, fragmentos | Adjuntos explícitos y visibles como chips, con estimación de tokens. Selección desde el visor | 3 |
| Temperatura, contexto, salida, threads, `keep_alive` | Panel "Avanzado" con defaults seguros | 3 |
| Apply changes | Requiere escritura, diff y permisos; ver [10](10-tool-calling.md) | 5 |

## Contexto

- **[V]** El default de Ollama en este equipo es 4096 y 0.18.3 trunca sin avisar. MateIDE envía siempre `num_ctx`.
- Default propuesto: 8192 (o el máximo del modelo si es menor). Subirlo cuesta memoria y tiempo.
- El `ContextManager` reserva espacio de salida, estima y, si no entra, **avisa y pide elegir**: quitar adjuntos, recortar mensajes viejos o subir el contexto. Nunca deja que trunque el servidor. Se envía `truncate: false` donde la versión lo respete **[H]**.
- Cambiar `num_ctx` entre turnos recarga el modelo **[H]**: mantenerlo fijo por conversación.

## Accesibilidad, temas, i18n

Variables CSS actuales (`theme.ts`, `themes/`), textos con `t()` y entrada en `src/i18n/en/`. La región de streaming anuncia estado (generando, detenido, error) con `role="status"`, no cada token. Todo operable por teclado.
