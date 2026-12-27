# 14 · Roadmap de implementación

**[P]** Las horas son una estimación de desarrollo de una persona, con pruebas y textos en es/en. No son una medición y tienen un margen amplio.

| Fase | Tema | Horas | Complejidad |
|---|---|---|---|
| 0 | Pruebas previas y arreglos | 12–22 | Baja |
| 1 | Detección y conexión | 20–28 | Baja |
| 2 | Modelos | 32–48 | Media |
| 3 | Chat nativo | 40–56 | Media |
| 3B | Claude Code + Ollama (experimental) | 12–20 | Media |
| 4 | Métricas y persistencia | 32–48 | Media |
| 5 | Herramientas | 60–90 | Alta |
| 6 | Agentes locales | 50–80 | Alta |
| 7 | Orquestación híbrida | 70–110 | Alta |
| 8 | Hardware | 24–40 | Media |
| 9 | Embeddings y RAG | 60–90 | Alta |
| **Total** | | **412–632** | |

```mermaid
flowchart LR
  F0-->F1-->F2-->F3-->F4-->F5-->F6-->F7
  F1-->F3B
  F2-->F8
  F4-->F9
```

Rollback común: cada fase va detrás de un ajuste `ai.enabled` (apagado por defecto), en módulos nuevos; revertir es apagarlo o revertir sus commits. No se migran datos de Claude.

## Fase 0 · Pruebas previas y arreglos

- **Objetivo:** cerrar las hipótesis que condicionan el diseño.
- **Alcance:** las 5 pruebas de [03 §10](03-ollama-api-research.md) (ejecutan inferencia: requieren autorización); arreglar S1 y S2 de [11](11-security.md); verificar S6; corregir el conteo de `claude.ts`.
- **Dependencias:** ninguna. **Afectados:** `quickopen.ts`, `diagrams/inventory.ts`, `assistant.ts`, `claude.ts`. **Nuevos:** `src/main/secretPaths.ts`, `scripts/test-secrets.mjs`.
- **Historias:** como usuario, ningún symlink me expone un `.env`.
- **Tareas:** spikes, módulo único de secretos, deduplicación por `message.id`.
- **Aceptación:** resultados escritos; tests nuevos y actuales en verde.
- **Pruebas:** symlink a `.env`; respuesta de varios bloques.
- **Riesgos:** los resultados cambian el alcance de 3B y 4. **Rollback:** revertir commits.

## Fase 1 · Detección y conexión

- **Objetivo:** saber el estado de Ollama y configurar el endpoint.
- **Alcance:** 10 estados de [06](06-model-manager.md), ajustes, indicador. **Dependencias:** F0.
- **Afectados:** `shared.ts`, `preload/index.ts`, `main/index.ts`, `health.ts`, `App.tsx`, i18n. **Nuevos:** `src/ai/types.ts`, `src/main/ai/{ollama,config,ipc}.ts`, `src/renderer/ai/LocalAI.tsx`.
- **Historias:** ver si Ollama está listo; cambiar el endpoint con aviso si no es local.
- **Tareas:** cliente HTTP, detección, `handle()` con validación de remitente.
- **Aceptación:** cada estado muestra una acción; sin Ollama la app se ve igual.
- **Pruebas:** servidor falso (rechazo, timeout, HTML, versión vieja).
- **Riesgos:** falsos positivos en Windows/macOS sin prueba manual. **Rollback:** ajuste apagado.

## Fase 2 · Modelos

- **Objetivo:** listar, descargar, borrar, cargar. **Dependencias:** F1.
- **Afectados:** `electron-builder.yml`, `LocalAI.tsx`. **Nuevos:** `src/ai/ndjson.ts`, `resources/models/catalog.json`, `src/renderer/ai/Models.tsx`.
- **Historias:** descargar con progreso y cancelar; borrar con confirmación; elegir predeterminado.
- **Tareas:** progreso por capa, filtros, metadatos, detección de cloud.
- **Aceptación:** cancelar detiene y reintentar retoma; los cloud se marcan.
- **Pruebas:** streams falsos con error a mitad; disco insuficiente.
- **Riesgos:** catálogo desactualizado; disco al 92 % en este equipo. **Rollback:** ocultar pestaña.

## Fase 3 · Chat nativo

- **Objetivo:** conversar con streaming y contexto del proyecto. **Dependencias:** F2.
- **Afectados:** `Assistant.tsx`, `Markdown.tsx`, `styles.css`. **Nuevos:** `src/ai/context.ts`, `src/main/ai/{service,store}.ts`, `src/renderer/ai/{Chat,useChat}.ts(x)`.
- **Historias:** generar y detener; regenerar y editar; adjuntar un fragmento; exportar.
- **Tareas:** IPC con lotes, abort por ventana, `ai.sqlite` (conversaciones y `usage` mínimo), recorte explícito.
- **Aceptación:** nunca se trunca sin aviso; cerrar la ventana corta la generación; el Asistente con Claude no cambia.
- **Pruebas:** NDJSON partido; corte sin `done`; migración.
- **Riesgos:** regresión al separar `Assistant.tsx`; latencia en CPU. **Rollback:** selector oculto; `ai.sqlite` queda sin uso.

## Fase 3B · Claude Code contra Ollama (experimental)

- **Objetivo:** abrir una sesión de Claude Code con un modelo local. **Dependencias:** F0, F1.
- **Afectados:** `shared.ts` (`TermCreateReq`), `terminal.ts`, `Terminal.tsx`, `Agents.tsx`. **Nuevos:** `src/main/ai/claudeProfile.ts`.
- **Historias:** lanzar un agente existente con modelo local, sin cambiar mi configuración.
- **Tareas:** perfil de entorno resuelto en main (el renderer manda un id, no variables), aviso de contexto y soporte.
- **Aceptación:** las demás terminales no heredan las variables; `/status` muestra el endpoint local.
- **Pruebas:** entorno del hijo; `settings.json` con bloque `env`.
- **Riesgos:** muy lento; lo rompe una release. **Rollback:** quitar el perfil.

## Fase 4 · Métricas y persistencia

- **Objetivo:** tablero unificado. **Dependencias:** F3.
- **Afectados:** `Usage.tsx`, `usageModel.ts`, `usage.ts`, `StatusBar.tsx`, `Terminal.tsx:231`. **Nuevos:** `src/ai/usage.ts`, `src/main/ai/tracker.ts`.
- **Historias:** ver tokens por proveedor, modelo y día; ver contexto y tokens/s.
- **Tareas:** agregaciones, estimación y reconciliación, unión con Claude.
- **Aceptación:** reportado y estimado se distinguen; ausente no es 0; los totales de Claude no cambian salvo la corrección de F0.
- **Pruebas:** fixtures de métricas completas, parciales y ausentes.
- **Riesgos:** semántica de `prompt_eval_count`. **Rollback:** ocultar filtros.

## Fase 5 · Herramientas

- **Objetivo:** leer, proponer cambios y ejecutar con aprobación. **Dependencias:** F3, F4.
- **Afectados:** `quickopen.ts`, `status.ts`, `DiffModal.tsx`. **Nuevos:** `src/main/ai/tools/*`, `permissions.ts`, `audit.ts`.
- **Historias:** ver el diff antes de aplicar; deshacer; negar un comando.
- **Tareas:** registro, lectura primero, luego escritura, al final comandos.
- **Aceptación:** nada con efecto sin aprobación; escapes de ruta rechazados.
- **Pruebas:** traversal, symlinks, TOCTOU, inyección en un archivo.
- **Riesgos:** el más alto en seguridad; modelos chicos fallan. **Rollback:** apagar por nivel de riesgo.

## Fase 6 · Agentes locales

- **Objetivo:** perfiles ejecutados por MateRuntime. **Dependencias:** F5.
- **Afectados:** `Agents.tsx`, `agents.ts`, `observe/view.ts`, `missionModel.ts`. **Nuevos:** `src/main/ai/runtime.ts`, `src/ai/agent.ts`.
- **Historias:** ejecutar un agente con límites; verlo en Live Tasks.
- **Tareas:** bucle, límites, worktree por escritor, `ObservedSession`.
- **Aceptación:** respeta presupuesto, iteraciones y timeout; cancelable.
- **Pruebas:** proveedor falso con guiones.
- **Riesgos:** calidad insuficiente en hardware actual. **Rollback:** ocultar "Modelo local".

## Fase 7 · Orquestación híbrida

- **Objetivo:** tareas con dependencias entre proveedores. **Dependencias:** F6.
- **Afectados:** `AgentGraph.tsx`, Mission Control. **Nuevos:** `src/ai/plan.ts`, `src/main/ai/{scheduler,orchestrator}.ts`.
- **Historias:** aprobar un plan; cancelar una tarea o todo.
- **Tareas:** grafo, cola, envío a Claude con confirmación, reintentos.
- **Aceptación:** sin escritores simultáneos sobre un archivo; nada sale sin confirmación.
- **Pruebas:** ciclos, fallos parciales, conflicto de hash.
- **Riesgos:** complejidad y expectativas. **Rollback:** ocultar planes.

## Fase 8 · Hardware y optimización

- **Objetivo:** recomendaciones y benchmark. **Dependencias:** F2.
- **Afectados:** `Models.tsx`, catálogo. **Nuevos:** `src/main/ai/hardware.ts`, `benchmark.ts`.
- **Historias:** saber qué modelo me conviene.
- **Tareas:** medición, clasificación, benchmark.
- **Aceptación:** estimado y medido diferenciados.
- **Pruebas:** tabla de casos de clasificación.
- **Riesgos:** estimaciones erradas. **Rollback:** quitar etiquetas.

## Fase 9 · Embeddings y RAG

- **Objetivo:** búsqueda semántica local. **Dependencias:** F4, F5.
- **Afectados:** `context.ts`, `LocalAI.tsx`. **Nuevos:** `src/main/ai/{embed,index,search}.ts`.
- **Historias:** preguntar por el proyecto sin adjuntar a mano.
- **Tareas:** fragmentación, índice incremental en SQLite (sin base vectorial hasta medir), exclusión de secretos.
- **Aceptación:** reindexa solo cambios; secretos nunca indexados.
- **Pruebas:** repo de ejemplo con consultas esperadas.
- **Riesgos:** tiempo de indexado en CPU; requiere descargar un modelo de embeddings. **Rollback:** borrar el índice.
