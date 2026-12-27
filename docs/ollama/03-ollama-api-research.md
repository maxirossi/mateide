# 03 — Investigación de la API de Ollama

> Fecha de consulta: 2026-12-27. Ollama instalado: **0.18.3** (2026-03-25). Última publicada: **0.40.26** (2026-12-24).

Marcas usadas:

- **[V]** verificado en este equipo, con consultas de solo lectura.
- **[C]** verificado en el código fuente del tag `v0.18.3`.
- **[D]** según la documentación oficial actual, que describe 0.40.x y no siempre aplica a 0.18.3.
- **[H]** hipótesis o inferencia: hay que probarla antes de depender de ella.

## 1. Conclusiones

1. La versión instalada está unos nueve meses y muchas releases atrás. La API nativa que necesita el MVP ya existe en 0.18.3, pero varias garantías que hoy documenta Ollama no existen ahí.
2. **El contexto por defecto en este equipo es de 4096 tokens** [C][D]: se decide por VRAM (menos de 24 GiB → 4k). `llama3.2` admite 131072 y `llama3` 8192 [V]. El cliente tiene que enviar `options.num_ctx` siempre.
3. **En 0.18.3 un prompt que no entra se trunca en silencio** [C] (`truncate` vale `true` salvo que se pida lo contrario; se descartan mensajes viejos). La documentación actual dice que `/v1/messages` devuelve `400 prompt is too long`; no es el comportamiento de 0.18.3.
4. `llama3:latest` **no soporta tools** y `llama3.2:latest` sí las declara (`capabilities: ["completion","tools"]`) [V]. Declarar no es lo mismo que usarlas bien: un modelo de 3B es poco fiable como agente [H].
5. Los tokens cacheados (`prompt_eval_cached_count`) **no existen en 0.18.3** [C]; se reportan desde 0.33.3.
6. Claude Code puede usar Ollama por `/v1/messages` (desde 0.14.0), pero Anthropic **no da soporte** a modelos que no sean Claude.
7. No hay una API oficial documentada para buscar en la librería de modelos.

## 2. Estado local [V]

| Dato | Valor |
| - | - |
| `GET /api/version` | `{"version":"0.18.3"}` |
| Binario | `/usr/local/bin/ollama`, servicio activo |
| `llama3.2:latest` | 2,0 GB, 3.2B, `Q4_K_M`, contexto máx. 131072, `completion`, `tools` |
| `llama3:latest` | 4,7 GB, 8.0B, `Q4_0`, contexto máx. 8192, `completion` |
| `GET /api/ps` | sin modelos cargados |
| Cloud | habilitado (`GET /api/status` → `disabled:false`) |
| Hardware | Ryzen 7 5700G (16 hilos), 30 GiB visibles, Radeon Vega integrada, 47 GB libres en `/` (92 % usado) |

## 3. Endpoints nativos

Base: `http://127.0.0.1:11434`. La API local no pide autenticación [D].

**Correcciones a la lista del pedido:** `/api/delete` es **`DELETE`**, no `POST` [C]. El resto de los métodos es correcto. `/api/version` y `/api/tags` también aceptan `HEAD`, y `GET /` responde `Ollama is running` [C].

Todos los de la tabla existen en 0.18.3 [C]. No se ejecutó ninguno que genere, descargue, cree o borre.

| Endpoint | Método | Request (principal) | Response (principal) | Streaming | Uso en MateIDE |
| - | - | - | - | - | - |
| `/api/version` | GET | — | `version` | No | Detección y compatibilidad |
| `/api/tags` | GET | — | `models[]`: `name`, `size`, `digest`, `details`, `remote_host`/`remote_model` | No | Lista de instalados |
| `/api/ps` | GET | — | `models[]`: `size`, `size_vram`, `expires_at`, `context_length` | No | Modelos en memoria |
| `/api/show` | POST | `model`, `verbose` | `capabilities`, `details`, `model_info`, `parameters`, `template`, `license` | No | Metadatos y capacidades |
| `/api/chat` | POST | `model`, `messages[]`, `tools`, `format`, `options`, `think`, `keep_alive`, `stream`, `truncate`, `shift` | `message{content,thinking,tool_calls}`, `done`, `done_reason`, métricas | NDJSON, por defecto | Chat y agentes |
| `/api/generate` | POST | `model`, `prompt`, `system`, `suffix`, `images`, `keep_alive` | `response`, métricas | NDJSON, por defecto | Cargar/descargar de memoria; tareas de un turno |
| `/api/pull` | POST | `model`, `insecure`, `stream` | `status`, `digest`, `total`, `completed` | NDJSON | Descargas con progreso |
| `/api/delete` | DELETE | `model` | 200 sin cuerpo útil | No | Borrado con confirmación |
| `/api/create` | POST | `model`, `from`, `system`, `parameters`, `template`, `quantize` | `status` | NDJSON | Fuera del MVP (variantes con `num_ctx`) |
| `/api/embed` | POST | `model`, `input`, `truncate`, `dimensions`, `keep_alive` | `embeddings`, `prompt_eval_count`, duraciones | No | Fase de RAG |

### 3.1. Cancelación y errores

- **Cancelar** = abortar la request HTTP (`AbortController`). No hay endpoint de cancelación. El servidor puede registrar `499` si se cancela antes de generar [D].
- **Descargas:** abortar `POST /api/pull` detiene la descarga; repetir el pull la retoma desde lo ya bajado [D][H: probar en 0.18.3].
- **Errores HTTP:** cuerpo `{"error": "..."}`. Relevantes: `400` (parámetros; también `"<model>" does not support thinking`), `404` (modelo inexistente), `500`, `503` (cola llena) [D].
- **Errores a mitad del stream:** llega una línea `{"error": "..."}` con status `200` ya enviado. **Un stream que termina sin `done: true` está incompleto** [D]. El cliente debe tratar ambos casos.
- Los endpoints compatibles (`/v1/*`) usan SSE y errores con `error.type` y `error.message` [D].
- Cola: `OLLAMA_MAX_QUEUE` (512), `OLLAMA_NUM_PARALLEL` (1 fuera de MLX), `OLLAMA_MAX_LOADED_MODELS` (3 en CPU) [D].

### 3.2. Cargar, descargar y `keep_alive` [D]

- Precargar: `POST /api/generate` con `{"model": "..."}` sin `prompt`.
- Liberar: lo mismo con `"keep_alive": 0`.
- Por defecto el modelo queda 5 minutos. `keep_alive` acepta duración, segundos o negativo (indefinido), y pisa `OLLAMA_KEEP_ALIVE`.
- Cambiar `num_ctx` obliga a recargar el modelo [H].

### 3.3. Parámetros (`options`)

`num_ctx`, `num_predict`, `temperature`, `top_k`, `top_p`, `min_p`, `seed`, `stop`, `num_thread`, `num_gpu`, `num_batch` [C]. `keep_alive`, `think` y `format` van fuera de `options`.

### 3.4. Mensajes y tool calling [C]

`Message`: `role`, `content`, `thinking`, `images`, `tool_calls`, `tool_name`, `tool_call_id`. `ToolCall`: `id`, `function{index, name, arguments}`, donde `arguments` es un **objeto**, no un string JSON.

Las tools se declaran como `{"type":"function","function":{name,description,parameters}}` y se pueden usar con streaming [D]. No hay `tool_choice`: no se puede forzar ni prohibir una tool salvo no enviándola.

## 4. Métricas [D][C]

En la última línea del stream (`done: true`) o en la respuesta sin stream. Duraciones en **nanosegundos**.

| Campo | Significado | 0.18.3 |
| - | - | - |
| `prompt_eval_count` | Tokens de entrada | Sí |
| `prompt_eval_cached_count` | Leídos de caché | **No** (0.33.3) |
| `prompt_eval_duration` | Evaluación del prompt | Sí |
| `eval_count` | Tokens de salida | Sí |
| `eval_duration` | Generación | Sí |
| `load_duration` | Carga del modelo | Sí |
| `total_duration` | Total | Sí |

- Todos usan `omitempty` en 0.18.3 [C]: **la ausencia significa "no disponible", no cero**.
- La release 0.30.2 indica que desde entonces el backend llama.cpp **incluye** los tokens cacheados en la cuenta. Por lo tanto, en 0.18.3 `prompt_eval_count` podría contar solo lo evaluado y quedar por debajo del contexto real en turnos sucesivos [H, importante para [08](08-token-tracking.md)].
- No hay endpoint de tokenización ni `count_tokens`. Antes de enviar solo se puede estimar.
- Durante el stream no llegan contadores parciales; hay que estimar y reconciliar al final.
- Si el usuario cancela, no llega el fragmento `done` y no hay métricas reales.
- Velocidad: `eval_count / (eval_duration / 1e9)`. El tiempo al primer token lo mide el cliente.

## 5. Formas de integración

| Opción | A favor | En contra | Mantenimiento |
| - | - | - | - |
| **REST nativa** (`/api/*`) | Todo el control: `num_ctx`, `keep_alive`, `think`, métricas completas, `pull`/`ps`/`show`. Sin dependencias (`fetch` de Node) | Hay que escribir el parser NDJSON y los tipos | Bajo: superficie chica |
| **`ollama-js`** (MIT, 0.6.4) | Tipos oficiales, cubre todos los endpoints | `abort()` solo corta requests con stream y las corta todas; las no-stream no se pueden cancelar; `pull` no reenvía campos extra. Suma `whatwg-fetch` | Bajo-medio |
| **Compatible OpenAI** (`/v1`) | Sirve luego para LM Studio, llama.cpp, OpenRouter | **No permite fijar el contexto** por request [D]; menos métricas; sin `tool_choice` | Medio |
| **Compatible Anthropic** (`/v1/messages`) | Es lo que usa Claude Code | Sin `count_tokens`, `cache_control`, `tool_choice`; no permite fijar `num_ctx` | Lo consume Claude Code, no MateIDE |
| **CLI `ollama`** | Útil para detectar versión y `serve` | Parsear salida humana es frágil; puede no estar en `PATH` | Alto |

**Recomendación:** REST nativa con un cliente propio y chico en el Main Process. MateIDE ya evita dependencias de runtime (ver `package.json`) y necesita `num_ctx`, cancelación por request y métricas, que las APIs compatibles no dan. Los tipos de `ollama-js` sirven de referencia. La compatibilidad OpenAI queda para un adaptador futuro.

## 6. Claude Code con Ollama (datos para la estrategia B)

### 6.1. Variables de entorno

Lo que inyecta `ollama launch claude` en 0.18.3 (`cmd/launch/claude.go`) [C]:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:11434   # según OLLAMA_HOST
ANTHROPIC_API_KEY=                          # vacía a propósito
ANTHROPIC_AUTH_TOKEN=ollama                 # requerido, Ollama lo ignora
CLAUDE_CODE_ATTRIBUTION_HEADER=0
ANTHROPIC_DEFAULT_OPUS_MODEL=<model>
ANTHROPIC_DEFAULT_SONNET_MODEL=<model>
ANTHROPIC_DEFAULT_HAIKU_MODEL=<model>       # también lo usan las tareas de fondo
CLAUDE_CODE_SUBAGENT_MODEL=<model>
# CLAUDE_CODE_AUTO_COMPACT_WINDOW solo para modelos cloud
```

y ejecuta `claude --model <model>`.

Además, para un modelo local conviene [D][H]:

- `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<num_ctx real>`: Claude Code **asume 1M de contexto para un ID que no reconoce**. Con 4096 reales y truncado silencioso, fallaría sin avisar.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`: corta telemetría, reportes de error, auto-update y release notes.
- `CLAUDE_CODE_MAX_OUTPUT_TOKENS` acorde al modelo.

### 6.2. Configuración por proceso

**Es viable** pasar estas variables solo al proceso hijo, sin tocar `~/.claude` ni el entorno global: es lo que hace `ollama launch` con `cmd.Env`. Salvedad [D]: un bloque `env` en algún `settings.json` puede pisar las variables del shell; hay que revisar con `/status`. `--settings <json>` permite imponer valores en la sesión.

`CLAUDE_CONFIG_DIR` separaría sesiones e historial, pero cambiaría dónde quedan los transcripts que MateIDE pueda leer y ocultaría la configuración del usuario. No usarlo por defecto.

### 6.3. Capacidades y límites

| Aspecto | Estado |
| - | - |
| Herramientas | `tool_use`/`tool_result` soportados [D]. Depende del modelo: sin capability `tools` no sirve; con modelos chicos, argumentos inválidos frecuentes [H] |
| `tool_choice` | No soportado [D] |
| Streaming | SSE con los eventos estándar [D]. En 0.18.3 `message_start` trae una estimación (caracteres/4) y `message_delta` los valores reales [C] |
| Subagentes | Funcionan con `ollama launch` desde 0.15.5 [D]. En CPU se ejecutan en cola sobre el mismo modelo [H] |
| Sesiones / resume | Las maneja Claude Code localmente, igual que siempre [H]. Reanudar en Ollama una sesión creada con Claude (o al revés) puede fallar por bloques `thinking` o tamaño [H] |
| Contabilización | `usage.input_tokens`/`output_tokens` = contadores de Ollama. Sin campos de caché ni `count_tokens`: Claude Code estima (`/context` aproximado) [D]. Los costos que muestre no valen [H] |
| Caché de prompt | `cache_control` ignorado. 0.19.0 mejoró el hit rate de KV cache para esta API; 0.18.3 no lo tiene |
| WebSearch / WebFetch | La búsqueda usa la nube de Ollama. WebFetch consulta `api.anthropic.com` salvo `skipWebFetchPreflight` [D] |
| Contexto requerido | **64k o más** recomendado por Ollama para agentes [D]. El system prompt y las tools de Claude Code no caben en 4k [H] |
| Contexto en 0.18.3 | La API Anthropic no permite pasar `num_ctx`: hay que usar `OLLAMA_CONTEXT_LENGTH` en el servicio (global) o un modelo derivado con Modelfile |

### 6.4. Autenticación, suscripción y offline

- Con `ANTHROPIC_AUTH_TOKEN` no se usa el login de claude.ai; no hace falta suscripción para la inferencia [D]. Si una instalación nueva pide onboarding o login igual, debe probarse [H].
- Inferencia local: el código no sale del equipo si el modelo no es `:cloud` y WebSearch/WebFetch no se usan [H].
- **Offline no está garantizado por documentación** [H]: Claude Code tiene un chequeo de conectividad en el primer arranque y tráfico no esencial. Probar sin red antes de prometerlo.
- Instalar Claude Code requiere internet.

### 6.5. Licencias y distribución

- Claude Code es propietario (© Anthropic PBC, [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)) [D].
- Según [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance): quien lo preinstale o ejecute en su producto no puede modificar el binario ni restringir sus métodos de autenticación, no puede revender ni intermediar el uso, y no puede usar la marca como propia. Desarrolladores terceros no pueden ofrecer login de claude.ai.
- MateIDE debe **lanzar el `claude` que instaló el usuario**, sin empaquetarlo. Si esta forma de uso necesita algo más es una consulta legal, no técnica.
- [LLM gateway](https://code.claude.com/docs/en/llm-gateway): *"Anthropic doesn't support routing Claude Code to non-Claude models through any gateway"*. Cualquier release de Claude Code puede romper la combinación.
- Ollama y `ollama-js` son MIT. **Cada modelo tiene su licencia** (Llama: licencia comunitaria de Meta, con condiciones de uso y atribución); mostrarla desde `/api/show`.

## 7. Detección e instalación por sistema

| | Linux | macOS | Windows |
| - | - | - | - |
| Instalación oficial | `install.sh` (requiere `sudo`) o tarball `.tar.zst` | `Ollama.dmg`, macOS 14+ | `OllamaSetup.exe`, sin administrador |
| Ejecutable | `/usr/bin` o `/usr/local/bin` | `Ollama.app/Contents/Resources/ollama`; la app ofrece enlazarlo en `/usr/local/bin` | `%LOCALAPPDATA%\Programs\Ollama` |
| Servicio | systemd `ollama.service`, usuario `ollama` | App en la barra de menú | App en segundo plano |
| Actualizar | Re-ejecutar el script o el tarball (borrar antes `/usr/lib/ollama`) | La propia app | La propia app |
| Variables | `systemctl edit ollama` | `launchctl setenv` | Variables de usuario |
| Modelos | `/usr/share/ollama` (servicio) | `~/.ollama` | `%HOMEPATH%\.ollama` |
| Logs | `journalctl -u ollama` | `~/.ollama/logs` | `%LOCALAPPDATA%\Ollama` |

Fuentes [D]: [Linux](https://docs.ollama.com/linux), [macOS](https://docs.ollama.com/macos), [Windows](https://docs.ollama.com/windows), [FAQ](https://docs.ollama.com/faq).

- Escucha en `127.0.0.1:11434`; `OLLAMA_HOST` lo cambia. `OLLAMA_ORIGINS` controla CORS, irrelevante si las llamadas salen del Main Process.
- Modo solo local: `OLLAMA_NO_CLOUD=1` o `"disable_ollama_cloud": true` en `~/.ollama/server.json`. Con el servicio systemd, ese `~` es el del usuario `ollama` [H].
- **Modelos cloud:** un modelo `:cloud` pedido a `localhost` **envía el contexto a ollama.com**. `localhost` no garantiza privacidad: hay que mirar `remote_host`/`remote_model` en `/api/tags` y `/api/show` y marcarlos o bloquearlos.

## 8. Catálogo de modelos

- `ollama.com/library` es una página HTML. `https://ollama.com/api/library` responde 404 (probado el 2026-12-27).
- `https://ollama.com/api/tags` es público y documentado, pero lista **modelos cloud**, no el catálogo descargable.
- **Propuesta:** catálogo curado y versionado dentro del repo (nombre:tag, familia, tamaño, capacidades, licencia, RAM mínima) más un campo libre `nombre:tag`. Verificar con `/api/show` después de descargar. Sin scraping.

## 9. Compatibilidad de la versión instalada

| Función | Desde | ¿En 0.18.3? |
| - | - | - |
| `capabilities` en `/api/show` | 0.6.4 | Sí |
| Salidas estructuradas (`format` con JSON Schema) | 0.5.0 | Sí |
| `context_length` en `ollama ps` | 0.10.0 | Sí |
| `/v1/messages` | 0.14.0 | Sí |
| `ollama launch claude` | 0.15.0 | Sí |
| Mejora de KV cache en `/v1/messages` | 0.19.0 | No |
| `prompt_eval_cached_count` | 0.33.3 | No |
| Correcciones de `ollama launch claude` (contexto real, límites de salida, tools diferidas) | 0.40.x | No |
| `400 prompt is too long` en `/v1/messages` | posterior a 0.18.3 | No [C] |

**Sugerencia:** fijar 0.18.3 como mínimo para la API nativa (probando contra ella) y recomendar actualizar; para Claude Code + Ollama, exigir una versión reciente. El número exacto debe salir de pruebas [H]. **No se actualizó nada.**

## 10. Pendiente de probar (requiere autorización, porque ejecuta inferencia)

1. `prompt_eval_count` en turnos sucesivos en 0.18.3.
2. Tool calling real con `llama3.2` y con un modelo de código.
3. Cancelación de chat y de pull, y reanudación.
4. Velocidad en CPU con `num_ctx` 4k, 16k y 32k.
5. Claude Code contra Ollama: primer arranque, sin red, y contexto.

## Fuentes

- [Índice de la documentación](https://docs.ollama.com/llms.txt) · [Chat](https://docs.ollama.com/api/chat) · [Usage](https://docs.ollama.com/api/usage) · [Errors](https://docs.ollama.com/api/errors) · [Context length](https://docs.ollama.com/context-length)
- [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) · [Anthropic compatibility](https://docs.ollama.com/api/anthropic-compatibility) · [Claude Code integration](https://docs.ollama.com/integrations/claude-code)
- [ollama/ollama v0.18.3](https://github.com/ollama/ollama/tree/v0.18.3) · [Releases](https://github.com/ollama/ollama/releases) · [ollama-js](https://github.com/ollama/ollama-js)
- [Claude Code: env vars](https://code.claude.com/docs/en/env-vars) · [model config](https://code.claude.com/docs/en/model-config) · [LLM gateway protocol](https://code.claude.com/docs/en/llm-gateway-protocol) · [network config](https://code.claude.com/docs/en/network-config)
