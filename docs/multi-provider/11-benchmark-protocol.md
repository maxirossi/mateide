# Protocolo: MateNotes

Mismo pedido (`scripts/acceptance/mate-notes-05-prompt.txt`), misma aceptación independiente (14 chequeos HTTP y
estáticos, sin clics), carpeta nueva y vacía, Python con librería estándar.

| Variante | Comando (`node scripts/experiment-matenotes.mjs …`) |
|---|---|
| A, Claude orquestado | `claude --run --authorize-external --billing <archivo>` |
| B, Ollama orquestado | `ollama --run --model qwen2.5-coder:7b` |
| C, control de un agente | `single --run --authorize-external --billing <archivo>` |

`--billing` es `<userData>/billing/claude.json`, la confirmación hecha en MateIDE. Sin `--run` solo muestra lo que haría.

Comparar: chequeos aprobados, falsos positivos, correcciones, tokens, costo informado, duración. Repetir varias veces antes
de concluir. El control usa otro prompt de sistema y ningún reintento: mide la orquestación completa, no un solo factor.

"Pruebas automatizadas" del pedido original: el motor no deja que los agentes escriban tests en el producto; las pruebas
son las de MateIDE y la aceptación.

B: no correr hasta resolver la refrigeración. A y C usan poca CPU local, pero las validaciones siguen bajo el corte.
