# Asistente y ajustes

Paso **IA** del asistente: tarjetas Claude Code CLI, Ollama Local y Sin proveedor, con estado, versión, sesión, modelo,
"Configurar" y "Probar conexión" (detección, sin inferencia). Ollama queda preseleccionado si está disponible; nunca se
preselecciona un servicio externo.

Ajustes: Autonomous Mode → **IA del proyecto**: proveedor y modelo por defecto, equipo, proveedor por agente,
autorización externa y permisos guardados. Los límites se eligen al iniciar cada ejecución. Los cambios valen para las
ejecuciones nuevas.

Persistencia: el registro de proyectos de MateIDE (el que manda) y una copia en `.mateide/project.json`, sin secretos ni
permisos. Un proyecto anterior sin bloque `ai` sigue funcionando.

El "equipo de agentes" se guarda, pero todavía no cambia qué agentes llama el motor.
