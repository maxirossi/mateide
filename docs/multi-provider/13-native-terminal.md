# Terminal nativa

Autonomous Mode → **Claude Code · Terminal nativa**: elegí la carpeta, **Instalar agentes y skills**, **Abrir Claude
Code** y escribí `/mate-start <requerimiento>`. Para continuar: `/mate-resume`.

Se instalan en el proyecto, sin pisar nada: 11 agentes en `.claude/agents/`, las skills `mate-start` y `mate-resume`, el
hook `.claude/hooks/mate-hook.mjs` y sus entradas en `.claude/settings.json`. El hook necesita `node` 22 o más en el PATH.

La sesión principal coordina; los subagentes no tienen la herramienta `Agent`. Mission Control y Live Tasks los muestran
porque leen las transcripciones de Claude Code. El hook guarda ejecución y delegaciones en
`.mateide/native/state.sqlite`; el plan con sus tareas está en `.mateide/native/plan.md`.

## Diferencias con el loop automático

- Las verificaciones las hace la sesión según las instrucciones: **no hay validación determinista de MateIDE**.
- Los agentes pueden ejecutar comandos, con los permisos normales de Claude Code y sin el sandbox de MateIDE.
- El corte térmico a 90 °C **no** alcanza a esta sesión.

## Sin verificar

No se probó con una sesión real. La documentación no detalla qué recibe el hook en `UserPromptSubmit` al invocar una
skill, ni los campos de `StopFailure`; por eso hay un respaldo en la primera delegación. La próxima renovación de cuota no
llega a los hooks: se ve con `/usage`.
