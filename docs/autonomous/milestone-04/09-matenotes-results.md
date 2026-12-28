# MateNotes — sin resultado

Los agentes **no** llegaron a generar la aplicación. No hay código de producto ni aceptación sobre él.

## Preparado antes de generar

- Pedido: `scripts/acceptance/mate-notes-prompt.txt`.
- Aceptación independiente (12 chequeos por HTTP, reinicio incluido; la página se revisa de forma estática, sin clics): `scripts/acceptance/mate-notes.mjs`.
- Recorrido con proveedor simulado: completado, 0 correcciones, aceptación 12/12.

## Intento real `attempt-2026-12-28T11-23-41` (hora UTC en el log)

| Hora | Hecho |
|---|---|
| 11:23:41 | preflight 8/8, empieza el Architect |
| 11:23:54 | pico de 85,8 °C; el Architect termina a los 92 s |
| 11:25:14 | contrato v1; empieza el Planner |
| 11:25:24 | 90,6 °C: se cancela la inferencia y se pausa |
| 11:25:34 | 92 °C: Ollama seguía calculando |
| 11:25:40 | 93,9 °C: parada crítica; el proceso se cae (`paused -> blocked` no permitido) |
| después | runner al 400 % y CPU en 94,5 °C hasta descargar el modelo con `ollama stop` |

## Qué mostró

1. Cancelar la petición no frena a Ollama. Corregido: ahora se descarga el modelo.
2. La parada crítica desde una pausa no estaba permitida. Corregido.
3. 4 threads no alcanzan. La calibración (pedido corto) llegó a 76,5 °C; con los pedidos largos del motor se pasaron los 90 °C. La calibración no era representativa.

Las dos correcciones tienen test con modelo simulado; no se probaron con el modelo real.

## Antes de reintentar

Revisar la refrigeración (disipador, pasta térmica, flujo de aire). Después, calibrar con un pedido largo, del tamaño de los del motor, y decidir threads (2 como punto de partida).
