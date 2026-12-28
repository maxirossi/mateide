# Limitaciones

- La app sigue usando el motor anterior.
- Sin prueba contra Claude CLI ni Ollama reales: en particular, no está comprobado que respeten los esquemas nuevos.
- La copia de trabajo no es un sandbox del sistema operativo.
- Los agentes no ven enlaces, dependencias instaladas ni artefactos (bases de datos, logs); lo que escriban fuera de
  los archivos de producto se descarta.
- Aplicar cambios no es atómico: un corte a mitad se detecta al reanudar, no se deshace.
- Una invocación a la vez por ejecución.
- El planner devuelve el plan; lo acepta quien llame al controller.
- `ledger.invoke` sigue siendo público: "único punto" es una regla de arquitectura, no algo que el lenguaje impida.
- Ver también los límites de 07 y 08.
