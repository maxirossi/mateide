# Modelo de amenazas

| Amenaza | Control | Límite |
|---|---|---|
| Un agente pisa o borra evidencia | trabaja en una copia; el store está fuera del workspace; publicación exclusiva; 0400; triggers | un proceso del mismo usuario sin sandbox puede cambiar permisos |
| Alteración posterior | SHA-256 por archivo y cadena global | detecta, no impide |
| Administrador malicioso | ninguno | puede reescribir archivos, base y cadena. Guardar `head()` fuera permite detectarlo; no se hace automáticamente |
| Cola de la cadena cortada | `head()` externo | sin ese ancla no se detecta |
| Secretos | redacción antes de sellar; archivos sensibles no se envían a proveedores externos; escritura fuera de la tarea rechazada | la redacción es heurística |
| Purga | solo persona con motivo; queda como entrada de la cadena | borra el contenido |
| Recursos ajenos | locks con fencing | cooperativos: no es aislamiento del sistema operativo |

Los locks no esperan: se conceden enteros o se rechazan, por eso no hay deadlock.

Retención: FULL_REDACTED guarda contenido; HASH_ONLY y DISABLED guardan solo el hash (`NOT_KEPT`), y entonces esa
evidencia **no se puede auditar**. Borrar una ejecución no borra su evidencia: hay que purgarla.
