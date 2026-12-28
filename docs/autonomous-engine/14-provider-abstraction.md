# Abstracción de proveedores (PROPOSED)

```ts
interface ProviderAdapter {
  detect(): Promise<ProviderStatus>;                       // existe
  capabilities(): { fileTools: boolean; structuredOutput: boolean; resume: boolean; usage: "exact" | "estimated"; turnLimit: boolean; external: boolean; contextWindow: number | null };
  execute(req: AgentExecutionRequest, signal: AbortSignal): AsyncIterable<AgentExecutionEvent>; // existe
}
```

| | Claude `-p` | Ollama | OpenAI u otros |
|---|---|---|---|
| Archivos | propios | los aplica MateIDE | según adaptador |
| Uso | reportado | reportado/estimado | según API |
| Costo | suscripción | local | API de pago: **fuera de alcance** por tu regla de costo cero |

Sin fallback automático entre proveedores (regla vigente).

## Mismo workflow con modelos chicos
El grafo de estados y los gates no cambian; cambia el **perfil de ejecución**:

| Ajuste | Modelo grande | Modelo local limitado |
|---|---|---|
| Tamaño de tarea | por funcionalidad | un archivo |
| Salida | agente edita | JSON con contenido; MateIDE escribe |
| Plan | del modelo | plantilla + contrato determinista |
| QA | agente | casos estructurados ensamblados por código (`assembleTests`) |
| Reintentos | pocos | más, con temperatura variable |

**VERIFIED**: con `llama3.2` 3B ninguna ejecución real terminó bien; con 8B, no siempre. Fijar expectativas por modelo.
