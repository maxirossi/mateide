# 04 · Estrategias de integración

Base: [02](02-claude-integration-audit.md) (código, commit `668f5d8`) y [03](03-ollama-api-research.md) (Ollama). **[V]** verificado · **[H]** hipótesis · **[P]** propuesta.

## A. Ollama nativo

MateIDE llama a `/api/*` y administra conversaciones, herramientas, permisos y agentes.

```mermaid
flowchart LR
  UI --> IPC --> RT[MateRuntime] --> P[OllamaProvider] --> O[(Ollama)]
  RT --> T[Tool registry + permisos]
```

- A favor: control total (`num_ctx`, `keep_alive`, métricas), no requiere Claude Code, prompts cortos aptos para hardware limitado.
- En contra: hay que construir lo que hoy aporta Claude Code (ejecución, herramientas, permisos, subagentes, contexto). Son las filas de mayor esfuerzo de la matriz de [02](02-claude-integration-audit.md).

## B. Claude Code con Ollama

Claude Code sigue siendo el runtime y apunta a `/v1/messages`.

```mermaid
flowchart LR
  UI --> PTY[terminal.ts + env propio] --> CC[claude] --> O[(Ollama /v1/messages)]
  CC --> FS[(transcripts)] --> OBS[observe] --> UI
```

| Punto pedido | Estado |
|---|---|
| Variables | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY=""`, modelos por alias, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_ATTRIBUTION_HEADER=0`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`. Lista completa en [03 §6](03-ollama-api-research.md) |
| Modelos | Necesitan capability `tools`. `llama3` local no sirve **[V]** |
| Herramientas y streaming | Soportados por la API compatible; sin `tool_choice`, `count_tokens` ni `cache_control` |
| Agentes y subagentes | Los de Claude Code; en CPU se encolan **[H]** |
| Sesiones | Transcripts habituales; mezclar proveedores al reanudar puede fallar **[H]** |
| Tokens | `usage` mapeado desde Ollama, sin caché en 0.18.3 |
| Autenticación y suscripción | No requiere login para inferir según la documentación **[H]** en instalación nueva |
| Offline | No garantizado; hay que probarlo sin red |
| Licencia | Lanzar el `claude` del usuario, sin empaquetarlo. Anthropic no da soporte a modelos que no sean Claude |
| Contexto | Recomendado 64k. La API compatible no acepta `num_ctx`: requiere `OLLAMA_CONTEXT_LENGTH` o un modelo derivado |
| Por proceso | Viable: variables solo en el hijo. `createTerminal` hoy no acepta `env` **[V]** (`src/main/terminal.ts`, `TermCreateReq` en `src/shared.ts:100`) |

- A favor: reutiliza casi toda la UI y la observación; poco código.
- En contra: con esta GPU y 64k de contexto, el procesamiento del prompt en CPU puede tardar minutos por turno **[H, no medido]**. Depende de un comportamiento no soportado.

## C. Híbrida

Un puerto de inferencia (Ollama) más dos runtimes: Claude Code (externo, opcionalmente contra Ollama) y MateRuntime (propio).

## Comparación

Valoración: ●●● mejor · ● peor. Es juicio de diseño, no medición.

| Criterio | Nativa | Claude Code + Ollama | Híbrida |
|---|---|---|---|
| Simplicidad | ● | ●●● | ● |
| Tiempo al primer valor | ●● (chat) | ●●● | ●● |
| Reutilización de código | ● (62,9 % de funciones con algo reutilizable) | ●●● | ●●● |
| Rendimiento local | ●●● | ● | ●●● |
| Compatibilidad | ●● | ● | ●● |
| Experiencia de usuario | ●● | ● en este hardware | ●●● |
| Privacidad | ●●● | ●● (tráfico de Claude Code a controlar) | ●●● en la vía nativa |
| Independencia tecnológica | ●●● | ● | ●●● |
| Mantenimiento | ●● | ● (cada release puede romperlo) | ●● |
| Seguridad | ●● (control propio, hay que construirlo bien) | ●● (permisos maduros de Claude) | ●● |
| Escalabilidad a otros proveedores | ●●● | ● | ●●● |
| Hardware limitado | ●●● | ● | ●●● |
| Offline | ●●● | ● (no garantizado) | ●●● en la vía nativa |

## Recomendación **[P]**

**C, construida por etapas y con la vía nativa como base.**

1. Primero el `InferenceProvider` de Ollama y el chat nativo sin herramientas.
2. Después, un perfil "Claude Code + Ollama" marcado como **experimental**, sin ser parte del MVP.
3. Al final, MateRuntime con herramientas y agentes.

Motivos, según el código: MateIDE no es un runtime (no hay bucle de agente), así que B es la única forma barata de tener agentes locales, pero es la peor para este hardware y no está soportada. La vía nativa no toca ninguna ruta de Claude.
