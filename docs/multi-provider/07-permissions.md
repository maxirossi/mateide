# Permisos

1. **Servicio externo**: por carpeta, solo con un diálogo nativo que contesta la persona; se guarda en
   `userData/autonomous/consent.json`. Sin eso, `start` se niega. Un archivo del proyecto no puede concederlo.
2. **Lectura y escritura**: los mismos pedidos por agente de siempre. Con Claude, la copia temporal recibe archivos solo
   si se autorizó la lectura, y cada archivo vuelve a pasar por `filesystem.write`.
3. Cambios fuera de los archivos asignados se descartan y quedan registrados (`execution.permission_required`).

Las pruebas y la aceptación independiente están fuera de la carpeta que ve el proveedor.

Además, todo proceso de Claude pasa por la política de facturación ([12](12-billing-policy.md)).
