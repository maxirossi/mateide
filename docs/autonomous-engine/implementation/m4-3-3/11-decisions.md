# Decisiones de arquitectura

1. **La próxima acción se deduce de lo guardado**, no de una cola en memoria: recuperar es volver a preguntar.
2. **Sin estados nuevos:** pausa o cancelación pedidas son una columna, no un estado.
3. **Los tests de aceptación los escribe QA antes de implementar**, fuera del workspace.
4. **Un valor incorrecto no va directo al developer:** primero un validador independiente, que solo puede pedir
   corrección o detener, nunca aprobar.
5. **Una expectativa discutida la cierra una persona**, no un agente.
6. **Segunda ronda, otra estrategia** (debugger); después, detenerse.
7. **Proveedores reales bloqueados en código** hasta decidir privacidad y aislamiento.
8. **Intervenir reutiliza** REJECT, decisiones, checkpoints y fork; solo se agregó la marca "rehacer".
