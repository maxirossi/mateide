# Persistencia (migración 5 de `ai.sqlite`)

```mermaid
erDiagram
  ai_runs ||--o{ ai_revisions : produce
  ai_runs ||--o{ ai_invocations : registra
  ai_revisions ||--o{ ai_test_results : prueba
  ai_invocations ||--o| ai_review_results : emite
  ai_invocations ||--o| ai_qa_results : emite
  ai_revisions ||--o{ ai_gate_results : evalua
  ai_runs ||--o{ ai_findings : acumula
  ai_findings ||--o{ ai_finding_history : historia
  ai_tasks ||--o{ ai_invocations : ejecuta
```

`ai_runs` suma `base_revision`, `head_revision`, `resume_to`, `resets_at` (las dos últimas aún sin uso: M4.2).

- Claves foráneas compuestas `(run_id, revision)`: no se puede guardar un resultado sobre una revisión no registrada.
- `ai_finding_history` es una tabla extra respecto de lo pedido, para el historial persistente.
- No duplica: `ai_usage` sigue siendo por request; `ai_task_attempts`, por intento de tarea; `ai_artifacts`, por archivo escrito. La invocación agrega lo que ninguna tenía: revisión de entrada y salida.

## Compatibilidad hacia atrás (tests)
- Bases de versiones 1, 2, 3 y 4, construidas con las mismas sentencias de cada migración y en WAL: migran, conservan la ejecución, sin violaciones de claves, y dejan `.pre-migration` en la versión original.
- Abrir dos veces no cambia el esquema.
- Si la migración falla a mitad, queda en versión 4 sin columnas nuevas y con sus datos.

No se probó sobre tu base real.

**Riesgo:** una vez que una versión nueva abre `ai.sqlite`, una versión anterior de MateIDE la rechaza ("written by a newer version"). Para volver atrás hay que restaurar `ai.sqlite.pre-migration`.
