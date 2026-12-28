# Limitaciones

- Agentes simulados: no está comprobado que un modelo real respete los formatos ni resuelva nada.
- Los prompts del catálogo siguen hablando del formato del motor viejo (por ejemplo `write_file`); el rol actual se
  agrega al contexto, sin probar con modelos.
- La app no usa este motor; no hay UI.
- Una tarea a la vez; una invocación a la vez.
- Sin replanificación automática ni restauración al mejor checkpoint tras una regresión.
- La clasificación por validador solo se pide en fallos de comparación; otro error dentro de un test mal escrito llega
  al developer y termina en NO_PROGRESS.
- Solo Python en el sandbox; sin sockets ni arranque real.
- Ver límites en 05, 06 y 08.
