# Checkpoints y ramas

`ai_checkpoints` (existente) guarda puntajes y hashes del motor web: no permite restaurar. Se dejó como está y se creó `ai_execution_checkpoints` + `ai_blobs` (contenido direccionado por hash, sin duplicados).

```mermaid
flowchart LR
  P[ejecución padre] --> C[checkpoint] --> B[(blobs)]
  C -- fork --> H[ejecución hija en carpeta propia]
```

- Se guardan código, tests, configuración y suites protegidas; artefactos solo por referencia.
- Posibles secretos, archivos > 5 MB, dependencias instaladas y enlaces externos **no se guardan**; el checkpoint queda `restorable: false` y no se puede bifurcar.
- La hija no hereda resultados, revisiones, QA ni aprobaciones; sí los hallazgos abiertos. Tiene presupuesto propio. El padre no se modifica.
- `materialize` solo escribe en carpetas vacías.

**Límites:** los blobs no se purgan y hacen crecer la base; si `fork` falla después de copiar, la carpeta destino queda con archivos; los checkpoints se toman a pedido (automatizarlo es del executor).
