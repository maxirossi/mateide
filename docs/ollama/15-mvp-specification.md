# 15 · Especificación del MVP

**[P]**

## Objetivo

Usar un modelo local desde MateIDE para conversar sobre el proyecto, **sin instalar Claude Code y sin cambiar nada de lo que hoy funciona con Claude**.

## Incluye

| Bloque | Contenido | Horas |
|---|---|---|
| F0 | Spikes y arreglos de seguridad y conteo | 12–22 |
| F1 | Detección, estados, endpoint (solo loopback), indicador | 16–24 |
| F2 reducida | Listar, en memoria, elegir modelo, descargar por `nombre:tag` con progreso y cancelar | 16–24 |
| F3 reducida | Chat con streaming, stop, regenerar, historial por workspace, adjuntos explícitos, `num_ctx` visible | 32–46 |
| F4 reducida | Tokens reportados por mensaje y conversación, tokens/s, contexto usado | 16–24 |
| **Total** | | **92–140** |

## No incluye

Herramientas, escritura o ejecución; agentes locales; orquestación; Claude Code + Ollama (fase 3B, aparte); borrar modelos; catálogo completo; endpoints remotos; modelos cloud (bloqueados); costos; RAG; benchmark.

## Criterios de aceptación

1. Con `ai.enabled` apagado la app se comporta igual que hoy.
2. Todos los tests actuales (`npm test`) y el smoke pasan.
3. En un equipo sin Claude Code se puede chatear con Ollama.
4. Ninguna petición sale a una dirección que no sea loopback.
5. Un modelo cloud no se puede seleccionar.
6. Un prompt que no entra genera un aviso, no un recorte silencioso.
7. Stop corta en el servidor y conserva el parcial.
8. Las métricas ausentes se muestran como "No disponible".
9. Textos en español e inglés; funciona en los cuatro temas.

## Pruebas

Unitarias con Ollama falso (`scripts/test-ai-*.mjs`, como los tests actuales) y una lista manual en Linux. Windows y macOS: al menos detección y chat antes de publicar.

## Publicación

Alpha con "IA local (experimental)", apagada por defecto. Rollback: apagar el ajuste; `ai.sqlite` y `ai-config.json` son archivos aparte.

## Limitación esperada

En este hardware la experiencia será útil para preguntas y redacción con modelos chicos; no reemplaza a Claude Code como agente de código. No se midió velocidad.
