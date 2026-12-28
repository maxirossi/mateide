# Persistencia y recuperación (PROPOSED)

Se extiende `ai.sqlite` con migraciones (el mecanismo existe en `store.ts`). No se usa event sourcing: estado actual en tablas, eventos como historial.

```mermaid
erDiagram
  ai_runs ||--o{ ai_tasks : tiene
  ai_runs ||--o{ ai_invocations : registra
  ai_runs ||--o{ ai_revisions : produce
  ai_revisions ||--o{ ai_test_results : prueba
  ai_revisions ||--o{ ai_gate_results : evalua
  ai_runs ||--o{ ai_findings : acumula
  ai_tasks ||--o{ ai_invocations : ejecuta
```

Nuevas: `ai_invocations`, `ai_revisions`, `ai_test_results`, `ai_findings`, `ai_gate_results`. Columnas en `ai_runs`: `resume_to`, `resets_at`, `head_revision`.

| Falla | Recuperación |
|---|---|
| Se cierra la app | `PAUSED(interrupted)`; reanudar es explícito |
| Muere el proceso del proveedor | invocación `unknown`; se compara la revisión; si cambió, se prueba antes de seguir |
| Cuota | `PAUSED(usage_limit)` con hora de reinicio |
| Edición manual mientras está pausada | revisión distinta: avisar e invalidar validaciones |
| Base corrupta | la ejecución se pierde; el código queda en disco |

Instantáneas: los checkpoints actuales guardan contenidos en la base; para repos grandes, objetos de Git con índice temporal, sin crear commits del usuario.

## Actualización M4.1
Implementado como migración 5 con ocho tablas y `base_revision`. Ver `implementation/m4-1/04-persistence.md`.
