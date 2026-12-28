# M4.3.3 — Autonomous Workflow Loop

Acumulado sobre `7aa3bb6`. Sin commits, sin inferencias, sin Ollama, sin tocar la base real ni MateNotes.

| Capacidad | IMPLEMENTED | TESTED | INTEGRATED | VERIFIED_WITH_REAL_PROVIDER | PENDING |
|---|---|---|---|---|---|
| Bucle persistente y scheduler | sí | sí (simulado) | con controller y executor | no | en la app |
| Flujo SDD (análisis → entrega) | sí | sí | en el bucle | no | prompts del catálogo |
| Autocorrección y clasificación | sí | sí | en el bucle | no | replanificar solo |
| Pausa, cancelación, recuperación | sí | sí | en el bucle | no | cortar tests en curso |
| Intervención y alternativa | sí | sí | usa checkpoints, ramas y decisiones | no | UI |
| Definition of Done (10 gates) | sí (M4.2) | sí | en el bucle | no | — |
| Retención del requisito e instrucciones | sí | sí | controller y executor | no | textos derivados (08) |
| Demo headless | sí | sí | — | no | — |
| Proveedores reales en el bucle | **bloqueados** | el bloqueo, sí | — | no | decisión futura |

"Tested" significa: controller, executor, sandbox, tests de Python y gates **reales**; agentes **simulados**.
**La aplicación MateIDE no usa este motor.**

## Fallo de un hito anterior corregido aquí
`fork` (M4.2.1) no copiaba el proveedor: la rama caía en `ollama` por defecto. Ahora lo conserva.
