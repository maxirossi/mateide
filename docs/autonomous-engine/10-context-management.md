# Gestión de contexto (PROPOSED)

Cada invocación recibe un **paquete**, no la conversación:

| Parte | Contenido | Tope sugerido |
|---|---|---|
| Rol | prompt del perfil | 2k tokens |
| Tarea | descripción y criterios | 1k |
| Contrato | interfaces acordadas (ya existe `shared-contract.ts`) | 2k |
| Referencias | rutas y revisión; el agente lee lo que necesita | 1k |
| Historial | resumen de intentos previos del mismo hallazgo | 1k |

- Sesión nueva por tarea; reanudar solo para corregir el trabajo propio.
- Entregas en `AgentResult`, máximo 2k tokens; salidas largas quedan como artefacto y se pasa la ruta.
- Resumen incremental = plan + tareas cerradas + hallazgos abiertos, generado por código.
- Ollama: `buildMessages` ya recorta y avisa lo omitido; un archivo por pedido (`developByFile`).
- Riesgo: menos contexto puede producir incoherencias entre capas; lo cubren el contrato compartido y los tests de integración.
