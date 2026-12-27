# 06 · Detección, Model Manager y hardware

**[V]** verificado · **[H]** hipótesis · **[P]** propuesta. Datos de Ollama en [03](03-ollama-api-research.md).

## 1. Detección **[P]**

```mermaid
flowchart TD
  A[GET /api/version] -->|respuesta válida| V{versión}
  A -->|conexión rechazada| B{resolveTool ollama}
  A -->|otra respuesta| P[Puerto ocupado por otro servicio]
  A -->|timeout| U[Servicio inaccesible]
  B -->|hay binario| D[Instalado, detenido]
  B -->|no hay| N[No instalado]
  V -->|menor al mínimo| I[Incompatible]
  V -->|menor a la recomendada| O[Desactualizado]
  V -->|al día| M{GET /api/tags}
  M -->|vacío| E[Sin modelos]
  M -->|con modelos| R[Listo]
```

- "Disponible sin CLI en PATH": la API responde y `resolveTool` no encuentra binario. Es un estado válido (endpoint remoto, Docker, app de escritorio).
- Versión mínima propuesta: 0.18.3 para la API nativa; una reciente para Claude Code. A confirmar con pruebas **[H]**.
- La versión "más nueva" no se consulta a internet sin permiso; la recomendada va fija en cada release de MateIDE.

## 2. Acciones desde la UI **[P]**

| Acción | Linux | macOS | Windows |
|---|---|---|---|
| Detect / Test Connection | API | API | API |
| Install | Abrir página oficial y mostrar el comando para copiar | Abrir descarga del `.dmg` | Abrir descarga de `OllamaSetup.exe` |
| Start | Mostrar `sudo systemctl start ollama` | Abrir `Ollama.app` | Abrir la app |
| Update | Instrucciones | La app de Ollama se actualiza sola | Ídem |
| Restart | Mostrar comando | Indicar reinicio de la app | Ídem |
| Configure Endpoint | Ajustes, con las reglas de [11](11-security.md) | | |
| Open Documentation | `open:external`, agregando los dominios oficiales | | |

MateIDE no ejecuta scripts remotos ni `sudo`. Todo lo que instale o actualice lo confirma y ejecuta el usuario.

En Linux no conviene que MateIDE lance `ollama serve`: correría con el usuario del escritorio y `~/.ollama`, no con los modelos del servicio (`/usr/share/ollama`), y se verían cero modelos.

## 3. Model Manager **[P]**

| Función | Cómo |
|---|---|
| Instalados | `GET /api/tags` + `POST /api/show` cacheado por `digest` |
| En memoria | `GET /api/ps` (`size`, `size_vram`, `context_length`, `expires_at`) |
| Disponibles, buscar, filtrar por familia, tamaño y capacidad | Catálogo curado local, más campo libre `nombre:tag` |
| Descargar | `POST /api/pull`; progreso sumando `completed`/`total` **por `digest`** (hay varias capas) |
| Porcentaje, total, velocidad, ETA | Calculados en el cliente con media móvil. El total crece a medida que aparecen capas; la ETA es estimada |
| Cancelar / reintentar | Abortar la request / repetir el pull |
| Eliminar | `DELETE /api/delete`, con confirmación que muestre tamaño y agentes que lo usan |
| Cargar / liberar | `/api/generate` sin prompt; `keep_alive: 0` |
| Modelo por defecto | Cascada: conversación → agente → proyecto → global |

Antes de descargar: comprobar espacio libre. Con un endpoint remoto no se puede medir y se indica.

### Metadatos

| Dato | Fuente |
|---|---|
| Nombre, familia, parámetros, cuantización, tamaño | `/api/tags`, `details` |
| Contexto máximo | `model_info["<arch>.context_length"]` |
| Contexto configurado | El `num_ctx` que envía MateIDE; `/api/ps` para el cargado |
| Tools, visión, embeddings, razonamiento | `capabilities` |
| Licencia | `/api/show` → `license`, si viene |
| Local o cloud | `remote_host` / `remote_model` |

### Catálogo

`resources/models/catalog.json`, versionado, con `schemaVersion`, fecha de revisión y, por entrada: `name`, `family`, `sizeBytes`, `capabilities`, `license`, `minRamGiB`, `notes`. Hay que sumarlo a `files` en `electron-builder.yml`. Sin scraping: no hay API oficial de búsqueda.

## 4. Hardware awareness **[P]**

| Dato | Fuente | Tipo |
|---|---|---|
| CPU, hilos, RAM total | `node:os` | Medido |
| RAM disponible | Linux `/proc/meminfo` (`MemAvailable`); en otros SO `os.freemem()`, que subestima | Medido / aproximado |
| Disco | `fs.statfs` sobre la carpeta de modelos | Medido |
| GPU | `app.getGPUInfo()` | Nombre; no garantiza que Ollama la use |
| VRAM | Sin fuente portable confiable | "Desconocida" |
| Modelos cargados y reparto CPU/GPU | `/api/ps` | Medido |
| Uso de CPU | `os.cpus()` por muestreo | Medido, de todo el equipo |

### Clasificación

Estimación: `memoria ≈ tamaño del modelo + caché de contexto + margen`. La caché crece con `num_ctx` y depende de la arquitectura, así que es una cota aproximada.

| Etiqueta | Regla inicial |
|---|---|
| Recommended | En el catálogo, entra con holgura (< 60 % de la RAM disponible) y hay benchmark o experiencia previa aceptable |
| Compatible | Entra con holgura |
| Limited performance | Entra, pero el benchmark da poca velocidad, o sin GPU y ≥ 7B |
| Insufficient memory | La estimación supera la RAM disponible |
| Insufficient disk space | La descarga no entra |
| Unknown compatibility | Faltan datos |

La UI muestra siempre "estimado" o "medido".

### Benchmark opcional

Prompt fijo y corto, con confirmación: mide carga, tiempo al primer token y tokens/s de entrada y salida. Se guarda por `digest` + `num_ctx`.

### Este equipo

Ryzen 7 5700G, 30 GiB visibles, iGPU Vega, 47 GB libres **[V]**. Por memoria entran modelos 3B a 8B cuantizados. Modelos de 14B o más pueden entrar pero se esperan lentos **[H]**. No se midió velocidad.
