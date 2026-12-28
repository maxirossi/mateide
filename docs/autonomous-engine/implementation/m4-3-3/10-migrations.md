# Migración 10

Dos tablas (`ai_workflows`, `ai_workflow_steps`) y dos columnas en `ai_runs` (`requirement_hash`, `validation_json`).

Probada sobre bases temporales: desde cada versión 1–9, interrumpida y restaurada (`test:executor`), y ensayo
`results/migration.txt` (9 → 10). **No se corrió sobre la base real**; el ensayo sobre una copia está descrito en
`../m4-3-2/10-migrations.md`.
