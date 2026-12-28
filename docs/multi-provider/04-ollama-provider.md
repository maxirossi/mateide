# Ollama local

Sin cambios de comportamiento: solo loopback, se rechazan modelos cloud, MateIDE ejecuta las herramientas.

Al llegar a 90 °C MateIDE cancela el pedido, mata sus procesos y descarga el modelo (`keep_alive: 0`). **No puede matar el
proceso de Ollama**: corre como el usuario de sistema `ollama`. En el incidente del milestone 0.4, cancelar no frenó el
cálculo; la descarga del modelo no se probó con hardware real.
