# Catálogo v3

Ya estaba integrado (ver `docs/autonomous/10-agents-v3.md`): 25 perfiles, 12 conectados y 13 deshabilitados.
Una sola fuente de verdad para los dos proveedores: el prompt del perfil más las reglas del motor. No se generan
definiciones `.claude/agents` ni se usa `--agents`: cada llamada lleva su prompt, y Claude no tiene la herramienta de
subagentes, así que no puede delegar por su cuenta.

Los perfiles v3 no imponen tecnología. Las reglas del motor sí: solo Python con la librería estándar, porque las
validaciones actuales son de Python.
