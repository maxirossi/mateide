# M4 — Autonomous Execution Engine: resumen ejecutivo

Fecha: 2026-12-28 · Base: commit `7aa3bb6` · Claude Code instalado: 2.1.358 · Solo investigación y diseño.

Etiquetas usadas en todos los documentos:
- **VERIFIED**: leído en el código, en `claude --help`, en la documentación oficial o en los registros de MateNotes.
- **INFERRED**: deducido de lo anterior, sin prueba directa.
- **PROPOSED**: diseño nuevo, no existe todavía.

## La conclusión en cinco puntos
1. **VERIFIED** MateIDE ya tiene un motor determinista (`src/autonomous/engine.ts`) con máquina de estados, permisos, sandbox, gates, correcciones, checkpoints y SQLite. La terminal nativa, que se usó en MateNotes, no pasa por él.
2. **PROPOSED** M4 = generalizar ese motor, no escribir otro. MateIDE decide tareas, transiciones y cierre; el proveedor solo ejecuta una invocación acotada.
3. **VERIFIED (documentación)** Claude Code permite esa invocación: `claude -p` con salida estructurada, id de sesión, reanudación y streaming. **VERIFIED en fase 0**: el adaptador funcionó con dos invocaciones reales cortas (ver 03); reanudar e interrumpir siguen sin probar.
4. **VERIFIED** Hay dos riesgos externos que ningún diseño resuelve solo (abajo).
5. **PROPOSED** Antes de construir: dos pruebas reales cortas (con tu aprobación, consumen cuota) y una decisión sobre distribución.

## Riesgos que condicionan el proyecto
| Riesgo | Evidencia | Impacto | Mitigación |
|---|---|---|---|
| `--bare` pasará a ser el defecto de `claude -p`, y `--bare` no usa el login de suscripción | **VERIFIED**, docs `headless` | El modo automático con suscripción puede dejar de funcionar en una actualización | Detectar la versión y las opciones; bloquear (nunca pasar a API key); mantener la terminal nativa como respaldo |
| Los términos no permiten que productos de terceros usen credenciales Free/Pro/Max en nombre de usuarios; distribuir Claude Code exige Commercial Terms | **VERIFIED**, docs `legal-and-compliance` | Uso personal con tu propio login: contemplado. Distribuir MateIDE: **UNKNOWN** | Consultar a Anthropic antes de publicar; adaptador desacoplado |
| Los límites anunciados asumen uso individual ordinario | **VERIFIED**, misma página | Loops desatendidos largos pueden chocar con cuota o política | Presupuestos estrictos y una ejecución a la vez |
| El sandbox actual quita los sockets | **VERIFIED**, `sandbox.ts:91` | **INFERRED**: los tests HTTP de MateNotes no correrían ahí | Reglas TCP de Landlock solo en loopback (ver 13) |

## MVP propuesto
Un solo workflow (plan → implementar en serie → test por MateIDE → revisión independiente → corrección → QA → validación), un proveedor real (Claude `-p`), proyectos creados por MateIDE, Python y Node, con presupuestos duros. Detalle en 18 y 17.

## Decisiones tomadas (2026-12-28)
1. MateIDE es para uso personal. El riesgo de distribución queda registrado y no bloquea.
2. El MVP trabaja solo sobre proyectos creados por MateIDE.
3. Fase 0 de `claude -p` autorizada y ejecutada (ver 03). Pendiente de la fase 0: el spike de red del sandbox, que no necesita inferencia.
