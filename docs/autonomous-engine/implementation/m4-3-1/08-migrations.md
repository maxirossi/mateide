# Migración 8

Tablas nuevas: `ai_contents`, `ai_agent_versions`, `ai_invocation_snapshots`, `ai_invocation_interventions`,
`ai_decisions`, `ai_decision_events`. Columnas: `scope` y `phase` en intervenciones; `seen_invocations`,
`seen_interventions`, `decision_mark` en checkpoints. Triggers de inmutabilidad, incluido sobre `ai_blobs`.

Aditiva. Intervenciones anteriores se leen como `REMAINING_EXECUTION`; checkpoints anteriores se acotan por fecha.
Probada desde las versiones 1 a 7 en bases temporales, **no en la base real**. Al abrirla, MateIDE deja
`ai.sqlite.pre-migration` y las versiones anteriores de la app la rechazan.
