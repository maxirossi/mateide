# Primera ejecución real: MateNotes (sesión 97875ea2)

Fuentes: transcripts de la sesión y de sus 8 subagentes, `.mateide/native/plan.md` y `state.sqlite`. El proyecto no se modificó.

## Qué se pidió
`/mate-start construí el proyecto descrito en @README.md, respetando las convenciones de @AGENTS.md. Usá Python con la librería estándar y SQLite.`
Antes hubo un `/mate-start` sin requisito (2 s antes de empezar a delegar): el orquestador dedujo uno en Node, lanzó `mate-database`, y lo detuvo al llegar el requisito real.

## Números
| | |
|---|---|
| Duración | 13 min 51 s (de la primera a la última línea del transcript principal) |
| Modelo | claude-sonnet-5-6 |
| Delegaciones | 8, de 5 tipos de agente (7 terminadas, 1 cancelada) |
| Tool calls | 131 (48 de la sesión principal, 83 de subagentes) |
| Tokens | 4.972.875 = 168 entrada + 125.072 salida + 4.444.799 lectura de cache + 402.836 escritura de cache |
| Tokens de subagentes | 1.215.967 (incluidos en el total) |
| Trabajo de agentes | 11 min 24 s; no hubo solapamiento |
| Intervenciones humanas | 1 (el segundo `/mate-start`) |

Agentes disponibles: 11 perfiles `mate-*` y los skills `mate-start` y `mate-resume`. Usados: database, backend, frontend, documentation, reviewer. No usados: developer, qa, debugger, planner, architect, validator.

## El ciclo
1. Desarrollo: datos, API, interfaz, tests de UI y README.
2. Revisión (`mate-reviewer`, 13:01:13): F1, el editor podía quitarle la categoría a una nota al guardar (bloqueaba AC2); F2, "Filtros" no respondía en móvil con el editor abierto (AC6).
3. Corrección (`mate-frontend`, 13:01:19 a 13:03:07): ambos, con tres tests nuevos.
4. Revalidación: la sesión principal reprodujo F1 y F2 en Chrome y corrió los tests (52 + 26); el mismo revisor releyó el código (13:04:06) y dio AC1–AC8 por cumplidos.
5. Cierre: plan 5/5 y mensaje final.

**Hubo un ciclo completo** Desarrollo → Revisión → Corrección → Revalidación → Fin. Límites de la revalidación: el revisor no ejecutó nada, el escenario B de F1 (falla la carga de categorías) lo probó el subagente que corrigió y el revisor solo lo leyó, y no hay commit ni hash que ate los resultados a los archivos.

Verificación posterior (sobre una copia): 52/52 tests Python y 26/26 de Node pasan.

## Quién controló qué
- **Claude Code**: el plan, qué delegar y cuándo, la ejecución de herramientas, los permisos (modo auto), la revisión y la decisión de dar el trabajo por terminado.
- **MateIDE**: instaló perfiles, skills y hook; el hook guardó estado; la interfaz leyó transcripts. No controló el ciclo ni verificó el resultado, y no avisó al terminar.

## Fallas de MateIDE que mostró la corrida
| Falla | Causa | Arreglo |
|---|---|---|
| No notificó el final | Nada conectaba el estado nativo con las notificaciones | `WorkflowLifecycleManager` |
| Flujos: 8,1M de cache y 360k de subagentes contra 4,44M y 1,22M en Gasto | Flujos sumaba el `usage` de cada línea (una por bloque), y "subagentes" no incluía cache | Una sola lectura, por `message.id` |
| Flujos: 7,8 s de tiempo de subagentes | Medía lo que tardó el lanzamiento en background, no el trabajo | Intervalos desde el lanzamiento hasta la notificación |
| `mate-database` aparecía "running" | El fin de un agente en background solo está en la notificación al padre; se miraba `meta.finished`, que no se escribe | La vista lee las notificaciones |
| El run del primer `/mate-start` quedó `running` | El hook no cerraba el anterior | Un `/mate-start` nuevo lo cancela |
| El hook daba una delegación por hecha al lanzarla | `PostToolUse` llega enseguida en background | Se cierra con `SubagentStop` |

## Estado final real
Terminado, **validación incompleta** según las reglas nuevas: la corrida es anterior a `result.json`. La evidencia de tests existe y es posterior al último cambio de código.

La auditoría completa de esta corrida se genera con `ExecutionAuditService` (ver `docs/audits/`).

## Fórmulas
- Tokens totales = entrada + salida + lectura de cache + escritura de cache, una vez por `message.id`, sesión más subagentes. El razonamiento ya está dentro de la salida.
- Trabajo de agentes (suma) = Σ intervalos de cada agente. (Reloj) = unión de esos intervalos.
- Duración total = última línea − primera línea del transcript principal (incluye las esperas).
