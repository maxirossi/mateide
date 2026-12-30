# Vista "Ejecución"

Muestra en vivo las corridas de `/mate-start` del proyecto abierto. Se abre desde el menú lateral (**Ejecución**, con un
contador cuando hay corridas en curso).

## Decisión de ubicación

El panel multiagente que ya existía (`RunSummaries`) vive dentro de Autonomous Mode, que viene apagado. La vista se
agregó como sección propia para no tener que activar M4.x. No hay un segundo orquestador: quien delega sigue siendo
Claude Code; MateIDE registra con el hook y muestra.

## Datos

Todo está en el proyecto, por corrida:

- `.mateide/runs/<runId>/plan.md` y `result.json`.
- `.mateide/native/state.sqlite`: corridas, delegaciones, `events`, `plan_versions` y `run_sessions`.

El `plan.md` compartido (`.mateide/native/plan.md`) ya no se usa. Las corridas anteriores a este cambio se muestran como
**histórico ambiguo**, sin pausa ni edición.

Las tareas son `- [ ] T1: texto (owner: mate-…)` y los criterios `- AC1: texto`, con `✓` cuando el orquestador los
verificó. "Requisitos OK" es, por lo tanto, lo que declaró el orquestador; la aprobación final se calcula aparte, contra
los tests observados.

## Pausa

Es cooperativa. Al pedirla, el hook rechaza delegaciones nuevas y queda **Pausa solicitada** hasta que no haya agentes
en curso y Claude cierre el turno. Lo que la sesión principal haga sin delegar no se interrumpe hasta ese momento.
**Reanudar** abre una terminal con `claude "/mate-resume <runId>"`; exige la suscripción confirmada en Salud.

## Proyectos ya instalados

Hay que actualizar el hook y las skills con **Instalar o actualizar el modo nativo**. Los archivos que alguien editó no
se pisan, y en ese caso la pausa puede no estar disponible.

## Límites

- Saber si el proceso de Claude Code sigue vivo solo funciona en Linux. En otros sistemas se informa el silencio.
- Dos sesiones en el mismo árbol ya no mezclan registros, pero sí pueden pisarse los archivos de código.

## Pruebas

`npm run test:liveview` (hook real, eventos simulados, sin inferencias).
