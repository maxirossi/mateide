# 00 · Resumen ejecutivo: Ollama en MateIDE

Fecha: 2026-12-27. Base: `maxirossi/mateide`, commit `668f5d8`. Investigación estática: no se implementó nada ni se ejecutó inferencia.

## Respuestas

| Pregunta | Respuesta |
|---|---|
| ¿Es viable? | Sí. Chat y modelos: riesgo bajo. Agentes locales con herramientas: viable, con mucho más trabajo |
| ¿Cuánto se reutiliza de lo de Claude? | De 35 funciones: 17,1 % sin cambios, 45,7 % parcial, 37,1 % nada. Con algo reutilizable 62,9 %; ponderado 40 %. Mide funciones, no esfuerzo ([02](02-claude-integration-audit.md)) |
| ¿Se reutiliza el sistema de agentes? | El formato de rol y el modelo de observación sí; la ejecución no, porque es de Claude Code |
| ¿Claude Code puede usar Ollama? | Sí (desde 0.14.0; hay 0.18.3), sin soporte de Anthropic y probablemente lento aquí. No probado |
| ¿Ollama sin Claude Code? | Sí, por la vía nativa |
| ¿Agentes Claude y Ollama juntos? | Sí, con MateIDE como mediador y confirmación al enviar contexto afuera. Fase 7 |
| ¿Tokens confiables? | Los reportados al terminar, sí. No los de requests canceladas. En 0.18.3 el contexto real en turnos sucesivos está por verificar |
| Arquitectura | Híbrida por etapas: `InferenceProvider` separado de `AgentRuntime` ([05](05-provider-architecture.md)) |
| MVP | Detección, modelos, chat nativo y tokens; sin herramientas ([15](15-mvp-specification.md)) |
| Horas | MVP 92–140; roadmap completo 412–632 |

## Hallazgos a atender ya

1. Un symlink permite ver un archivo secreto en el visor (`src/main/quickopen.ts:44-50`). Verificado por lectura, no explotado.
2. `claude.ts` probablemente sobrecuenta tokens en Flujos.
3. Ollama usa 4096 tokens de contexto aquí y 0.18.3 recorta en silencio.
4. Los modelos `:cloud` envían el contexto a ollama.com aunque el endpoint sea local, y el cloud está habilitado en este equipo.

## Riesgos técnicos

- Calidad y fiabilidad de tool calling en modelos chicos.
- Latencia en CPU.
- Dependencia de formatos no documentados de Claude Code, y combinación no soportada con Ollama.
- Seguridad al dar escritura y comandos a un modelo.
- Ollama instalado muy atrasado (0.18.3 contra 0.40.26).
- Windows y macOS sin prueba manual.

## Limitaciones con este hardware

Sin GPU utilizable: un modelo y una inferencia a la vez; 3B–8B razonables por memoria; agentes en cola; contextos grandes lentos. `llama3` no soporta herramientas. 47 GB libres de disco. Velocidad no medida.

## Decisiones antes de implementar

1. ¿Se aprueba el MVP sin herramientas, o los agentes locales son imprescindibles desde el principio?
2. ¿Se autorizan las pruebas de la fase 0, que ejecutan inferencia?
3. ¿Se actualiza Ollama? ¿Qué versión mínima se soporta?
4. ¿Se incluye Claude Code + Ollama como experimental? Conviene revisar antes los términos de Anthropic.
5. ¿Se bloquean los modelos cloud y los endpoints remotos en el MVP?
6. ¿Qué modelo de código se descarga para evaluar agentes?
7. ¿Los arreglos de seguridad y conteo van ahora, fuera de este proyecto?

## Documentos

[01 Arquitectura](01-current-architecture.md) · [02 Claude](02-claude-integration-audit.md) · [03 API de Ollama](03-ollama-api-research.md) · [04 Estrategias](04-integration-strategies.md) · [05 Proveedores](05-provider-architecture.md) · [06 Modelos](06-model-manager.md) · [07 Chat](07-chat-and-streaming.md) · [08 Tokens](08-token-tracking.md) · [09 Agentes](09-agent-runtime.md) · [10 Herramientas](10-tool-calling.md) · [11 Seguridad](11-security.md) · [12 UI/UX](12-ui-ux.md) · [13 Persistencia](13-persistence.md) · [14 Roadmap](14-implementation-roadmap.md) · [15 MVP](15-mvp-specification.md)
