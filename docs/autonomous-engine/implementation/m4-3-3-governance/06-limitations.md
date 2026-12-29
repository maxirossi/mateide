# Limitaciones

1. No verificado con ningún proveedor real; sin UI; el modo nativo no cambia.
2. Un incremento es una tarea. Si ninguna suite corresponde todavía, su review y QA no tienen ejecución de tests.
3. FULL_TEAM invoca a cada especialista y exige referencias a cosas existentes; no puede juzgar si lo que dijo es útil.
4. Las preocupaciones altas o críticas en revisión crean hallazgos; las medias y bajas solo quedan registradas.
5. La detección de garantías débiles es por frases y puede dar falsos positivos o negativos.
6. La duplicación de contexto detectada es solo de secciones idénticas; los tokens de contexto son estimados.
7. Los checkpoints no capturan locks ni el contexto de cada agente.
8. Un reporter de tests que escriba dentro del workspace puede pisar su propio archivo: se conserva lo que el motor
   ejecutó y selló.
9. La migración se ensayó sobre una base sintética, no sobre una copia de la real.
10. Rúbrica, mapeo a escenarios y tests tienen un solo autor. La rúbrica se escribió antes de la primera corrida de la
    suite, pero no hubo revisión independiente.
