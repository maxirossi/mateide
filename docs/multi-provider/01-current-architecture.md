# Arquitectura

| Pieza | Archivo | Reutilizada |
|---|---|---|
| Motor del loop | `src/autonomous/engine.ts` | sí, con ruteo por proveedor |
| Permisos | `permissions.ts` | sin cambios |
| Herramientas y validaciones | `tools.ts`, `gates.ts`, `contract.ts`, `web.ts` | sin cambios |
| Persistencia | `store.ts` (SQLite, esquema 4) | migración aditiva; copia `.pre-migration` |
| Térmica | `thermal.ts` | corte nuevo a 90 °C |
| Cliente Ollama | `ollama.ts` | sí |
| Proveedores | `src/autonomous/providers/` | nuevo |
| Catálogo de agentes | `agents.ts`, `agents-v3.ts` | sin cambios |
| IPC | `src/main/providers.ts` | nuevo |
| Interfaz | `ProviderCards.tsx`, `AISettings.tsx`, `NewProject.tsx`, `Autonomous.tsx` | |

La integración de Claude que ya existía (asistente, diagramas, base de datos) no cambió.
