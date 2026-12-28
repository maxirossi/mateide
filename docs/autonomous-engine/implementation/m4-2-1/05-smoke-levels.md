# Niveles de smoke

`MODULE_IMPORT < IN_PROCESS < APPLICATION_START < HTTP_LOOPBACK < USER_JOURNEY`

- **Requerido:** lo fija el contrato de la ejecución (`create({ smoke })`), no el plan.
- **Demostrado:** lo observa el harness. `IN_PROCESS`: un handler HTTP definido en el producto respondió con estado < 400 durante un test aprobado. `MODULE_IMPORT`: se importó un módulo del producto. La marca `smoke` solo elige candidatas.
- Este sandbox demuestra hasta `IN_PROCESS`. Un nivel mayor deja `BLOCKED / UNSUPPORTED_ENVIRONMENT`.

**Atención:** el valor por defecto es `APPLICATION_START`, así que una ejecución que no autorice `IN_PROCESS` se bloquea al planificar.

**Límites:** productos que no son servidores `http.server` (CLI, bibliotecas) solo pueden demostrar `MODULE_IMPORT`. Test y producto comparten proceso: la observación frena errores, no código hostil.

Desde M4.3.1 el valor por defecto es `IN_PROCESS`, aprobado para el MVP; ver `../m4-3-1/`.
