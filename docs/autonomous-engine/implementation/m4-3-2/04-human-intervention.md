# Intervención humana

Los alcances son los de M4.3.1. El tamaño del bloque se reserva al armar el contexto y Provenance lo agrega al prompt,
así que lo registrado como incorporado es lo que se envió.

El caso MongoDB → PostgreSQL está en el test 12 y en `14-example.md`. La decisión anterior sigue en el historial y,
si estaba aprobada, también aparece en el prompt: la precedencia declarada pone la instrucción por encima. Que el modelo
la respete no está garantizado; para retirarla del prompt hay que reemplazarla o rechazarla en el registro.
