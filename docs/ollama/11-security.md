# 11 · Seguridad

Auditoría estática sobre el commit `668f5d8`. No se hicieron pruebas dinámicas ni de explotación. **[V]** verificado en código · **[H]** hipótesis · **[P]** propuesta.

## 1. Base actual

| Control [V] | Ubicación |
|---|---|
| `contextIsolation`, `sandbox`, sin `nodeIntegration` | `src/main/index.ts:117-122` |
| Popups denegados y navegación bloqueada | `src/main/index.ts:126-129` |
| CSP `default-src 'self'; style-src 'self' 'unsafe-inline'` | `src/renderer/index.html:5` |
| `open:external` solo `https://github.com/` y `https://matelabs.site` | `src/main/index.ts:226-228` |
| Markdown sin HTML crudo | `src/renderer/Markdown.tsx:5-6` |
| AppImage sin sandbox pide consentimiento | `src/main/index.ts:96-107` |
| Terminales con dueño por ventana | `src/main/terminal.ts:120-123` |
| Procesos lanzados sin shell (salvo el PTY y la consulta de `PATH`) | `src/main/env.ts:137-160` |
| Redacción heurística de secretos | `src/decisions/redact.ts` |

La CSP impide que el renderer llame a `http://127.0.0.1:11434`. **[P]** Mantenerla así: todo el tráfico a Ollama va en el main process.

## 2. Hallazgos previos a dar herramientas a un modelo

### S1 · Un symlink permite leer un archivo secreto **[V, por lectura]**
`readRepoFile` aplica `isSecret` al nombre pedido (`src/main/quickopen.ts:44`) y después solo comprueba que el destino real esté dentro del repo (`:48-50`). Un symlink `notas.txt → .env` pasa ambos controles.
**Arreglo [P]:** aplicar `isSecret` también a la ruta resuelta, relativa a la raíz. Agregar un test.

### S2 · Tres listas distintas de "secreto" **[V]**
`quickopen.ts:16`, `diagrams/inventory.ts:15` y `assistant.ts:18` (`TOOLS_DENIED`) difieren. Por ejemplo, `config/secrets.yaml` lo excluye `inventory` pero no `quickopen`.
**Arreglo [P]:** un único módulo `secretPaths.ts`.

### S3 · La raíz del repo no se valida en la mayoría de los handlers **[V]**
`repo:readfile`, `repo:files`, `notes:*`, `assistant:*`, `catalog:list` y otros usan `String(root)` (`src/main/index.ts:371-422`). Solo diagramas, DB y decisiones validan (`validRoot`, `diagrams/manager.ts:26-34`). El renderer elige la raíz.
**Arreglo [P]:** las herramientas de un agente reciben la raíz desde un registro del main (la carpeta abierta por esa ventana, `windowRepo`), nunca desde el renderer ni desde el modelo.

### S4 · El renderer puede ejecutar comandos arbitrarios **[V]**
`term:create` acepta cualquier `cwd` existente y un comando inicial de hasta 4000 caracteres (`src/main/terminal.ts:61-73`), y `term:write` escribe en la shell. Es esperable en un IDE, pero implica que un XSS en el renderer equivale a ejecución de código.
**Consecuencia [P]:** la salida de un modelo es contenido no confiable. Nada de HTML crudo, y "Run" sobre un bloque de código nunca automático.

### S5 · Sin validación del remitente IPC **[V]**
No se usa `event.senderFrame`; `ownWindow` solo comprueba que exista una `BrowserWindow` (`src/main/index.ts:298`). Tampoco hay `setPermissionRequestHandler`. El riesgo hoy es bajo porque no se carga contenido remoto.
**Arreglo [P]:** un wrapper `handle()` que verifique `senderFrame.url` y valide el payload, para los canales nuevos de IA y los de terminal.

### S6 · El Asistente hereda la configuración del repo abierto **[H]**
`claude -p` corre con `cwd: root` (`assistant.ts:163`) y `--allowedTools Read Grep Glob`. Según la documentación de Claude Code, el modo no interactivo carga `.claude/settings.json` (hooks incluidos) sin el diálogo de confianza. Además, un `Read` permitido sin patrón podría leer fuera del repo.
**A verificar** con un repo de prueba antes de afirmarlo. Si se confirma, afecta a los tres usos de `claude -p`.

### S7 · Datos en texto plano **[V]**
La cola de salida de cada pestaña de terminal se guarda en `localStorage` (`src/renderer/Terminal.tsx:20`, `:232-241`). Las conversaciones del asistente se guardan sin redacción ni permisos restringidos (`assistant.ts:48`).

## 3. Reglas para la integración **[P]**

### 3.1 Endpoint y SSRF
- Por defecto `http://127.0.0.1:11434`.
- El endpoint se configura solo desde la UI de ajustes, se persiste en el main y ningún canal IPC de inferencia acepta URLs.
- Solo `http:` o `https:`, sin usuario ni contraseña en la URL. Si no es loopback (`127.0.0.0/8`, `::1`, `localhost`), diálogo nativo que diga que el código y el contexto saldrán del equipo, y marca visible permanente "Remoto".
- `redirect: "error"` en `fetch`.
- MateIDE nunca cambia `OLLAMA_HOST` ni `OLLAMA_ORIGINS`.
- El puerto puede estar tomado por otro servicio: exigir una respuesta válida de `/api/version` antes de enviar código. Es una comprobación de compatibilidad, no una autenticación: otro proceso local puede imitarla.

### 3.2 Modelos cloud
Los modelos `*-cloud` / `:cloud` de Ollama se ejecutan en servidores de ollama.com aunque el endpoint sea local ([Cloud](https://docs.ollama.com/cloud)). Hay que detectarlos (por el sufijo y por los campos `remote_host` / `remote_model` de `/api/tags` y `/api/show`), excluirlos del modo "Local" y pedir confirmación explícita. **[P]** Sugerir `OLLAMA_NO_CLOUD=1` a quien quiera garantizarlo (comprobar que la versión instalada lo soporte).

### 3.3 Nunca cambiar de proveedor en silencio
Sin fallback automático de local a remoto. Compartir el resultado de un agente Ollama con un agente Claude transmite ese contenido a Anthropic: requiere confirmación.

### 3.4 IPC y streaming
- Canales `ai:*` con payloads validados (tipos, longitudes, ids).
- Un `AbortController` por ejecución, en el main, indexado por `runId` y `webContents.id`.
- Al destruirse la ventana, abortar sus ejecuciones (patrón `guarded`, `index.ts:424-433`); en `will-quit`, abortar todas (junto a `stopAssistant()`, `:478-484`).
- Lotes de tokens como en `terminal.ts`; comprobar `sender.isDestroyed()`.
- Tope de bytes por línea NDJSON y por respuesta.

### 3.5 Herramientas
El modelo solo propone llamadas; el main las valida y ejecuta. Ver [10-tool-calling.md](10-tool-calling.md).
- Rutas: rechazar absolutas y `..`; `realpath` de la raíz y del destino (del padre existente si el archivo es nuevo); lista de secretos sobre ambas rutas; negar `.git/`, `.claude/` y configuración de hooks para escritura.
- Comandos: ejecutable y argumentos separados, sin shell, entorno mínimo (no `process.env` completo), timeout, tope de salida y aprobación manual.
- Escritura: diff previo, comprobación de hash al aplicar y copia para rollback.
- Contenido de archivos y salidas de herramientas: se tratan como datos; no amplían permisos.
- Auditoría: registro local de cada llamada, con redacción.

### 3.6 Instalación y actualización de Ollama
Solo abrir la página oficial de descarga o mostrar el comando para copiar. Nunca `curl … | sh` automático ni `sudo` desde la app. Ver [06-model-manager.md](06-model-manager.md). Implica agregar `https://ollama.com/` y `https://docs.ollama.com/` a la lista de `open:external`, con coincidencia de origen exacto.

## 4. Orden sugerido **[P]**

1. S1 y S2 (pequeños, y valen aunque Ollama no se haga).
2. S3 y S5 en el diseño de los canales `ai:*`.
3. Verificar S6.
4. Recién después, herramientas de escritura y comandos.
