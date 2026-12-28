# 04 — Memoria de errores

Tabla `ai_memory` (SQLite): huella, categoría, contexto, agente, estrategia, resultado, si se resolvió, hash del cambio, número de intento, requisitos, evidencia y fecha.

- Se consulta por proyecto (workspace) y huella. No se comparte entre proyectos ni usa embeddings.
- Sirve para elegir la estrategia siguiente, mostrar al Developer lo que ya falló y activar el Debugger.
- Cada archivo guarda los hashes de las versiones que tuvo: una propuesta idéntica a una anterior se rechaza sin escribirla (evita oscilaciones).
