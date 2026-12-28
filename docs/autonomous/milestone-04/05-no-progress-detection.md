# Falta de progreso

| Veces que aparece el mismo error sin mejora | Acción |
|---|---|
| 2 | Debugger |
| 3 | archivos relacionados juntos, reescritura del módulo |
| 4 | tarea descompuesta |
| 5 | vuelve al mejor checkpoint y planifica otra alternativa |
| 6 | `blocked_no_progress` |

Además: 12 correcciones seguidas sin mejora, o 20 minutos sin mejora con al menos 3 correcciones fallidas (una inferencia lenta no se corta a la mitad). Mejora es un nuevo mejor puntaje o un problema resuelto por primera vez; guardar un archivo o cambiar de tarea no cuenta. Cada corrección registra `progress.fingerprint`.

Cambio de criterio: antes un problema agotado se apartaba y se seguía con otros; ahora termina la corrida. Cuesta perder arreglos posibles en otros problemas. La corrida pasa de `failed/no_progress` a `blocked/blocked_no_progress`.
