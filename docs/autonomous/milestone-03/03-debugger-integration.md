# 03 — Mate Debugger

Se activa cuando la memoria muestra que el Developer no pudo resolver el problema, que el mismo fallo se repite, que una corrección empeoró el resultado o que un problema ya resuelto volvió.

- Recibe: requisito, error real, código actual e intentos anteriores.
- Devuelve JSON: `cause`, `instructions`, `check`.
- Permisos: solo `read_file` y `report_result`. No escribe ni aprueba nada: su diagnóstico se valida con las mismas compuertas.
- Si da respuestas inválidas, la corrección sigue sin diagnóstico.

El número de intervenciones reales por corrida figura en `debuggerInterventions` de cada resultado.
