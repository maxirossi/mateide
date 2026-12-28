# Consumo

## Medido en MateNotes (VERIFIED)
| | Tokens | % |
|---|---|---|
| Total procesado | 4.972.875 | 100 |
| Coordinador | ≈3.756.957 | 75,6 |
| Subagentes | 1.215.967 | 24,4 |
| Cache read | 4.444.799 | 89,4 |
| Cache write | 402.836 | 8,1 |
| Output | 125.072 | 2,5 |

Procesado no es generado, y bajo suscripción no hay costo por token: lo escaso es la cuota.

## Propuestas y efecto esperado
| Medida | Ataca | Efecto (INFERRED) |
|---|---|---|
| Coordinar con código | contexto del coordinador | elimina la mayor parte del 75,6% |
| Verificar en navegador y tests desde MateIDE | capturas y salidas en contexto | alto |
| Sesión por tarea | arrastre de historial | medio; pierde parte del caché |
| `--tools` mínimo, sin MCP | prompt de herramientas | bajo-medio |
| Modelo menor para documentación | cuota | a medir |
| Re-revisión solo del diff | 160k de un recheck de 26 s | medio |

**Estimación sin verificar:** 40–65% menos tokens procesados para un proyecto como MateNotes. El 75,6% es el techo teórico, no el resultado: planificar y revisar siguen costando, y sesiones separadas escriben más caché. Se mide repitiendo MateNotes en la fase 4.

## Límites configurables
Por invocación: turnos y tokens. Por ejecución: invocaciones, tokens, minutos, correcciones. Aviso al 70%, pausa al 100%.
