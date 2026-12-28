# Consumo

`ai_usage` guarda por llamada: proveedor, modelo, tokens de entrada y salida, caché leída y creada, turnos, sesión,
herramientas, duración y costo informado. Los tokens se toman una sola vez, del evento `result`.

El costo es el que **informa el CLI** (equivalente). No se sabe si se factura: con suscripción no hay cargo por llamada,
pero sí consumo de cuota. Con Ollama no hay dato de costo. Una llamada que falla queda con tokens estimados.

El presupuesto de tokens cuenta entrada y salida, no la caché. Para Claude es 600.000 por defecto.
