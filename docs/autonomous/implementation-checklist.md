# Checklist

| Elemento | Estado |
|---|---|
| Máquina de estados, límites, detección de falta de progreso | Implementado y probado |
| Proveedor Ollama (solo local, streaming, cancelación) | Implementado y probado |
| Permisos, auditoría, revocación | Implementado y probado |
| SQLite con migraciones y recuperación | Implementado y probado |
| Aislamiento Landlock + seccomp (Linux x86_64) | Implementado y probado |
| Ciclo Developer → QA | Implementado; probado con proveedor falso |
| Ejecución real completa | Lograda 2 de 4 veces con `llama3`; 0 de 12 con `llama3.2` |
| Verificar entrada de línea de comandos y README pedidos | **Pendiente** |
| UI Autonomous Mode, diálogo de permisos | Implementado; recorrido en la aceptación |
| Pausa, reanudación y cancelación desde la UI | Implementado; probadas en el motor, no con clics |
| Asistente de proyecto, 5 plantillas, inicializador | Implementado y probado |
| Workspaces vacíos y creados por MateIDE | Implementado y probado |
| Repos existentes en Autonomous Mode | No habilitado |
| Catálogo de 16 agentes y presets | Implementado; 4 especialistas influyen en el motor |
| Ver, copiar, exportar, activar agentes | Implementado; solo "Ver" recorrido en la app |
| Capturas, galería, ZIP | Implementado y ejecutado |
| Auditoría visual | [docs/ui/visual-audit.md](../ui/visual-audit.md) |
