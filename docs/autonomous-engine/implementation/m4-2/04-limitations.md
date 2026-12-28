# Límites y pendientes

1. Sin executor: nada de esto corre todavía desde la app.
2. **G10 es más débil que lo pedido:** ejercita el handler en proceso; no comprueba que el producto arranque ni escuche en un puerto.
3. Tests y producto comparten proceso: código hostil podría falsear el informe (el nonce solo frena lo accidental) o esquivar la detección de sockets usando `_socket`, lo que termina en `FAILED` salvo que además capture el error.
4. G2 y los tests solo cubren Python.
5. La detección de secretos mira archivos cambiados de hasta 200 kB.
6. La suite protegida depende de que el executor la escriba fuera del workspace.
7. Volver a una versión anterior de MateIDE requiere restaurar el respaldo de `ai.sqlite`.

**M4.3:** executor, workflow y self-healing con proveedores simulados, y escritura del helper HTTP en proyectos nuevos.
