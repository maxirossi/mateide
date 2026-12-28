# 06 — Benchmark ×5 (motor 0.2)

Calculadora generada desde cero, `llama3:latest`, implementación `fdc267c5e3c0`, workspace limpio en cada corrida.

| Corrida | Escenario | Resultado auditado | Duración (s) | Tokens in/out | Inferencias | Correcciones | Cobertura |
|---|---|---|---|---|---|---|---|
| run-1 | — | FALSE_POSITIVE | 340 | 2984/1566 | 7 | 2 | 10/10 |
| run-2 | — | FAILED_MODEL | 505 | 3927/2476 | 10 | 5 | 7/10 |
| run-3 | — | FAILED_MODEL | 490 | 4339/2379 | 11 | 6 | 7/10 |
| run-4 | — | FAILED_MODEL | 227 | 1906/1141 | 5 | 0 | 0/10 |
| run-5 | — | FAILED_MODEL | 509 | 4984/2474 | 12 | 6 | 7/10 |

Medición original: 0 de 5 exitosas. Total: 2071 s, 18140 tokens de entrada y 10036 de salida, 19 correcciones.

## Re-puntaje (checker corregido)

El chequeo independiente tomaba como comando la línea de ayuda `python calculator.py <num1> <operator> <num2>` y además probaba una sola operación. Corregido y vuelto a correr sobre los mismos workspaces (`rescore.json` junto a cada serie; los informes originales no se modificaron):

| Corrida | Motor dijo | Re-puntaje |
|---|---|---|
| run-1 | completada | verdadero positivo (antes se contó como falso positivo: era un error del checker) |
| run-2 | fallida | verdadero negativo |
| run-3 | fallida | verdadero negativo |
| run-4 | fallida | falso negativo |
| run-5 | fallida | falso negativo |

Resultado corregido: **1 de 5 éxitos reales, 0 falsos positivos, 2 falsos negativos.** En run-2, 3 y 5 QA exigió que `10 + 5` imprimiera "Fifteen"; en run-4 QA dio tres respuestas inválidas seguidas.

La prueba de aceptación en Electron (mismo motor) también falló: `no_progress` en README.md, 7/10 requisitos, 13 inferencias, 11,2 minutos.

El motor 0.2 no registraba CPU, RAM ni prompts, por lo que esos datos figuran como no disponibles. Datos: `benchmark-report.json` y `artifacts/reliability/benchmark-*`.
