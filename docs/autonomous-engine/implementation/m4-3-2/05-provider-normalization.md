# Proveedores

`ExecutorProvider` = `AgentExecutionProvider` (que Claude y Ollama ya implementaban) + capacidades, límite de contexto,
parámetros reales y `preflight` sin inferencia.

| | Claude Code | Ollama | Fake |
|---|---|---|---|
| Externo | sí | no | configurable |
| Herramientas de archivos | sí | no: devuelve `files` en la respuesta | configurable |
| Parámetros | sin temperatura; `maxTurns` | los de `InferenceParams` | — |
| Preflight | consentimiento de carpeta + política de billing existente | modelo local instalado | — |

Sin fallback: si el proveedor de la ejecución no está disponible, se rechaza. La política de billing no cambió.

Los adaptadores de Claude y Ollama se probaron con implementaciones simuladas del CLI y del servidor, **no con los
reales**.
