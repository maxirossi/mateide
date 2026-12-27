# Pruebas

## Automatizadas

| Comando | Qué prueba |
|---|---|
| `npm test` | Suite completa del proyecto, incluidas las dos siguientes |
| `npm run test:autonomous` | 33 pruebas del motor con proveedor falso y sandbox real |
| `npm run test:projects` | 6 pruebas de creación de proyectos |
| `npm run e2e:autonomous -- <modelo>` | Motor sin UI con modelo real |
| `npm run screenshots` | Capturas de todas las secciones con datos sintéticos |
| `npm run screenshots:autonomous` | Aceptación en la app real con modelo real |

El ciclo de corrección (test que falla, arreglo, test que pasa) está demostrado con el proveedor falso (prueba 3). En CI sin Landlock algunas pruebas usan un ejecutor sin aislamiento, marcado en la salida.

## Ejecuciones reales (27/12/2026, CPU Ryzen 7 5700G, Ollama 0.18.3)

El código cambió entre corridas: no es una comparación controlada.

| Modelo | Intentos | Completadas | Causas de falla |
|---|---|---|---|
| `llama3.2` (3B) | 12 | 0 | Errores de sintaxis, tests de QA inutilizables, plan inválido |
| `llama3` (8B) | 4 | 2 | QA sin un caso por criterio (corregido); `AGENTS.md` exigido como entregable (defecto del motor, corregido) |

| Corrida completada | Tests | Tokens (entrada + salida) | Duración |
|---|---|---|---|
| Sin UI | 5/5 | 2.889 (1.943 + 946) | 3 min 18 s |
| Aceptación en la app | 5/5 | 3.219 (2.191 + 1.028) | 3 min 33 s |

Ninguna corrida real completada necesitó corregir: el ciclo de corrección no está demostrado con un modelo real hasta el éxito.

## Qué no cubrieron los tests en las corridas completadas

- Sin UI: las funciones pasaron mis chequeos, pero el programa da un traceback si se cierra la entrada mientras espera un número.
- Aceptación: las funciones pasaron, pero **`calculator.py` tiene el punto de entrada vacío (`pass`) y el README quedó igual al de la plantilla**. El requerimiento pedía ambos.

## No probado

Selector nativo de carpetas, atajo y menú (la prueba usa el botón lateral), app empaquetada, Windows y macOS.
