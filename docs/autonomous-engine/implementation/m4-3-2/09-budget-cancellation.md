# Presupuesto y cancelación

Antes de invocar: tiempo activo, invocaciones, correcciones (debugger), tokens observados (ahora **sí** impiden una
invocación nueva; antes solo advertían), temperatura, consentimiento y billing.

Los tokens no informados no cuentan. Un turno en curso puede pasarse del límite.

Corte: `AbortSignal` del pedido, timeout (el menor entre el del agente y el tiempo restante) o térmica (90 °C siempre;
87 °C para modelos locales). Lo que llegue después del corte se descarta. Un proveedor que ignora la señal no retiene al
executor, pero su proceso es responsabilidad del adaptador (Claude mata el grupo de procesos).
