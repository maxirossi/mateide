# Preflight del entorno

`src/autonomous/preflight.ts`. Antes de generar un proyecto web corre una aplicación de diagnóstico propia: Python, SQLite, archivos de datos, temporales, MIME, red denegada, lectura fuera del proyecto denegada, servidor HTTP y archivo estático. Si algo falla: `environment_error`, sin ninguna inferencia.

El único permiso agregado es lectura de `/etc/mime.types`; el resto de `/etc` sigue cerrado.

ENVIRONMENT_ERROR durante la ejecución: un `PermissionError` sobre una ruta del sistema lanzado desde la biblioteca estándar. El mismo rechazo pedido por una línea del proyecto es un defecto del proyecto. Nunca se le asigna al Developer.
