# Limitaciones conocidas

## Modelo
- La calidad del modelo decide el resultado. Con `llama3.2` (3B) ninguna ejecución real terminó bien; con `llama3` (8B) se logró, pero no siempre (ver [06](06-testing.md)).
- QA escribe los casos con el mismo modelo: puede pedir comportamiento equivocado o dejar casos sin cubrir. Hay un caso por criterio.
- En CPU, `llama3` genera unos 7 tok/s: una ejecución tarda varios minutos.

- "Completada" solo garantiza lo que los tests de QA cubren. En una corrida real el punto de entrada quedó vacío y el README sin cambios.

## Alcance
- Solo Python con librería estándar. Solo Linux x86_64 con Landlock ABI ≥ 6.
- No se modifican repos existentes, solo carpetas vacías o proyectos creados con MateIDE.
- Sin paralelismo, replanificación ni editor de agentes.
- El revisor solo da consejos cuando fallan los tests.

## Seguridad
- El aislamiento es Landlock + seccomp + rlimits sin namespaces: no es una máquina virtual. Un fallo del kernel lo rompería.
- La lectura de bibliotecas del sistema queda permitida para que Python funcione.
- El límite de memoria es por proceso.
- El código generado, al abrirlo o ejecutarlo fuera de Autonomous Mode (terminal, editor), no está aislado.
- El texto del requerimiento se guarda completo en `ai.sqlite`.

## Producto
- No hay borrado de historial desde la UI.
- Los eventos no alimentan Live Tasks, Mission Control ni notificaciones.
- Los nombres y descripciones de agentes y plantillas están en inglés también en la UI en español.
- El selector nativo de carpetas no se prueba automáticamente.
