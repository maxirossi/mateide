# Hoja de ruta (PROPOSED)

Las estimaciones son de mi tiempo de trabajo implementando en este repo (escritura y corridas de tests), aproximadas y con incertidumbre alta. No incluyen tu revisión ni las esperas de cuota.

| Fase | Entrega | Sale si | Estimación | Riesgo |
|---|---|---|---|---|
| 0 | ~~2 pruebas reales~~ (hecho), ~~distribución~~ (uso personal), spike de red del sandbox | capacidades confirmadas | 20–30 min | que `-p` no sirva como se espera |
| 1 | Revisiones de código, hallazgos, invocaciones, migraciones | tests verdes, sin cambio de conducta | 30–60 min | migración de datos |
| 2 | Estados nuevos y política de gates | adversariales de gates | 30–60 min | romper el motor actual |
| 3 | Executor y adaptador Claude por tarea | ciclo completo con fake | 40–90 min | formato del stream |
| 4 | Workflow con revisión, QA y self-healing; runners Python y Node; MateNotes real | completa o falla con motivo | 1–2 h | consumo, sandbox |
| 5 | UI de plan, hallazgos y gates | recorrido en Electron | 40–60 min | — |
| 6 | Repos existentes, backlog serial, paralelismo | — | no estimado | alcance |

Las fases 1 y 2 sirven aunque `claude -p` deje de ser viable: benefician a Ollama.

## Plan vigente tras la revisión
Las fases se reemplazan por M4.1 (fundaciones, hecho), M4.2 (estados, gates, recuperación), M4.3 (executor y self-healing simulados) y M4.4 (integración real, UI, benchmark). Las estimaciones de tiempo de arriba no son un compromiso.
