# Ruteo por causa raíz

Cada corrección emite `diagnosis.routed`: `detectedIn`, `rootCauseFile`, `relatedFiles`, `targets`, `assignedAgent`, `classification`, `suggestedAction`, `evidence`.

- Elementos DOM: si a la página le falta más de la mitad de lo que usa el script, la causa es el HTML.
- El Debugger puede proponer `rootCauseFile`; se acepta solo si es un archivo del proyecto.
- A partir de la tercera vez se corrigen juntos todos los archivos relacionados, y la tarea los lista.
- El identificador del problema no depende del archivo asignado: cambiar de destino no reinicia contadores.
