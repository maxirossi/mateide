# MVP (PROPOSED)

## Incluye
- Un workflow fijo, una ejecución a la vez, tareas en serie.
- Proyectos vacíos o creados por MateIDE; Python (stdlib) y tests de Node sin dependencias.
- Claude `-p` con suscripción; Ollama sigue funcionando como hoy.
- Plan validado, tests por el motor, revisión independiente, QA, correcciones con límites, gates, pausa y reanudación, auditoría.

## Excluye
Repos existentes, paralelismo, backlog, ejecución nocturna, instalar dependencias, navegador automatizado, otros proveedores, editor de workflows.

## Aceptación
1. Un requisito vacío no arranca.
2. Ninguna respuesta de agente cambia el estado por sí sola.
3. `COMPLETED` implica tests, revisión y QA sobre la misma revisión.
4. Matar la app en cualquier estado permite reanudar sin repetir trabajo confirmado.
5. Al agotar presupuesto o cuota, pausa y explica.
6. Los hallazgos no bloqueantes quedan listados al final.
7. Sin API keys ni fallback; la política de billing se comprueba antes de cada invocación.
8. MateNotes termina con estado verificable y consumo medido contra 4.972.875.

## Valores iniciales sugeridos
40 invocaciones · 40 turnos por invocación · 3.000.000 de tokens · 8 correcciones · 60 minutos · corte térmico 90 °C.

## Ajuste de la revisión
El presupuesto de tokens no es criterio de aceptación del primer experimento: M4-A valida el motor; M4-B optimiza consumo.
