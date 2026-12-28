# Consumo

`ai_usage` guarda por llamada: proveedor, modelo, tokens de entrada y salida, caché leída y creada, turnos, sesión,
herramientas, duración y costo informado. Los tokens se toman una sola vez, del evento `result`.

El costo es el **equivalente de API** que informa el CLI: una referencia, no un gasto. La CLI no informa lo facturado. El
uso de cuota se muestra solo si la CLI lo envía.

El presupuesto de tokens cuenta entrada y salida, no la caché. Para Claude es 600.000 por defecto.
