# Causas del intento detenido de MateExpenses

Intento `attempt-2026-12-28T08-01-54`: 70 inferencias, 24 validaciones con el mismo diagnóstico principal, 1/11 requisitos, unas 2 h 27 min sin progreso.

| Causa | Evidencia | Corrección |
|---|---|---|
| El sandbox negaba `/etc/mime.types` | traceback en `events.json`; 9 de 18 respuestas del Debugger hablan de MIME | ruta de solo lectura, preflight y ENVIRONMENT_ERROR |
| Se corregía donde el error aparecía | el Debugger pedía agregar elementos al HTML; las tareas iban a `app.js` | diagnóstico con archivo detectado y archivo causa |
| Sin corte global | 5 intentos por problema y 60 en total | corte por repetición, por fallos consecutivos y por tiempo |
| Contrato incumplido | Architect: `GET /transactions`; el backend exigía `/api/...` y no atendía POST | sondeo de cada ruta y método, y revisión de cada `fetch` |
| `database` usado sin importar | `app.py` | validador de imports, antes de arrancar el servidor |
