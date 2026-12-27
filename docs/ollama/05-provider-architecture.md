# 05 · Arquitectura de proveedores

Todo este documento es **[P]** propuesta. Nada está implementado.

## Decisión central

Inferencia y runtime de agentes son cosas distintas:

- **InferenceProvider:** recibe mensajes y devuelve tokens y pedidos de herramientas. `OllamaProvider`; más adelante uno compatible con OpenAI (OpenAI, LM Studio, llama.cpp, OpenRouter) y Gemini.
- **AgentRuntime:** ejecuta el bucle, las herramientas y los permisos. `ClaudeCodeRuntime` (envuelve lo que ya existe) y `MateRuntime` (propio, consume un InferenceProvider).

Por eso no se propone `ClaudeCodeProvider` como implementación de `AIProvider`: Claude Code no expone inferencia a MateIDE.

```mermaid
flowchart TB
  UI[Renderer] -- ai:* --> S[AI service · main]
  S --> MR[MateRuntime]
  S --> CR[ClaudeCodeRuntime]
  MR --> IP{{InferenceProvider}}
  IP --> OL[OllamaProvider]
  IP -. futuro .-> OA[OpenAI-compatible]
  MR --> TR[ToolRegistry]
  CR --> EX[terminal.ts · claude -p · observe/]
  MR --> TT[TokenTracker] --> DB[(ai.sqlite)]
  EX --> US[usage.ts] --> TT
```

## Interfaces propuestas

```ts
export type ProviderId = "ollama" | "openai-compatible";
export type RuntimeId = "claude-code" | "mate";

export interface AIModelCapabilities {
  completion: boolean; tools: boolean; vision: boolean; embedding: boolean; thinking: boolean;
}
export interface AIModel {
  provider: ProviderId; name: string; digest: string | null;
  family: string | null; parameterSize: string | null; quantization: string | null;
  sizeBytes: number | null; maxContext: number | null; license: string | null;
  capabilities: AIModelCapabilities;
  remote: boolean;            // cloud model: context leaves the machine
}
export interface AIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string; thinking?: string;
  toolCalls?: AIToolCall[]; toolCallId?: string; toolName?: string;
}
export interface AIToolCall { id: string; name: string; arguments: unknown }
export interface AIChatRequest {
  model: string; messages: AIMessage[];
  tools?: { name: string; description: string; inputSchema: object }[];
  format?: object;            // JSON Schema
  contextWindow: number;      // mandatory: never rely on the server default
  maxOutputTokens?: number; temperature?: number; threads?: number; keepAlive?: string;
}
export type AIStreamEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool-call"; call: AIToolCall }
  | { type: "done"; reason: "stop" | "length" | "tool-calls"; usage: AIUsageMetrics }
  | { type: "error"; code: AIErrorCode; message: string };
export type AIErrorCode = "unreachable" | "model-not-found" | "out-of-memory" | "bad-request" | "incomplete-stream" | "unknown";

/** null = the provider did not report it. Never fill with zero. */
export interface AIUsageMetrics {
  inputTokens: number | null; outputTokens: number | null;
  cacheReadTokens: number | null; cacheWriteTokens: number | null; thinkingTokens: number | null;
  promptEvalMs: number | null; evalMs: number | null; loadMs: number | null; totalMs: number | null;
  ttftMs: number | null;      // measured by MateIDE
}

export interface InferenceProvider {
  id: ProviderId;
  status(signal?: AbortSignal): Promise<ProviderStatus>;
  listModels(signal?: AbortSignal): Promise<AIModel[]>;
  chat(req: AIChatRequest, signal: AbortSignal): AsyncIterable<AIStreamEvent>;
}
/** Optional capability, only providers that manage local models. */
export interface ModelManager {
  pull(name: string, signal: AbortSignal): AsyncIterable<PullProgress>;
  remove(name: string): Promise<void>;
  loaded(): Promise<LoadedModel[]>;
  load(name: string, contextWindow: number): Promise<void>;
  unload(name: string): Promise<void>;
}
export interface AgentRuntime {
  id: RuntimeId;
  start(req: AgentRunRequest): Promise<{ runId: string }>;
  cancel(runId: string): Promise<void>;
  subscribe(cb: (e: AgentRunEvent) => void): () => void;
}
```

`ProviderStatus`, `PullProgress`, `LoadedModel`, `AgentRunRequest` y `AgentRunEvent` se definen en [06](06-model-manager.md) y [09](09-agent-runtime.md).

## Qué abstraer y cuándo

| Concepto | Decisión | Fase |
|---|---|---|
| `InferenceProvider` | Sí: es el punto de extensión real | 1 |
| `AIProviderRegistry` | Un `Map` en el AI service; no una clase propia | 1 |
| `ModelManager` | Interfaz opcional separada | 2 |
| `AIConversation`, `AIMessage`, `AIStreamEvent`, `AIUsageMetrics` | Tipos en `src/ai/types.ts` | 3 |
| `TokenTracker` | Módulo que registra y agrega | 4 |
| `ContextManager` | Función de armado y recorte del contexto | 3 |
| `AIToolRegistry` | Sí, con permisos | 5 |
| `AgentRuntime` | Recién cuando haya dos implementaciones | 6 |
| `AgentOrchestrator` | No antes de que existan dependencias entre tareas | 7 |
| `HardwareMonitor` | Módulo simple | 8 |

## Ubicación

Siguiendo las convenciones actuales (lógica pura compartida en `src/decisions`, `src/notify`; efectos en `src/main`; contrato en `src/shared.ts`):

```
src/ai/            types.ts, ndjson.ts, usage.ts, context.ts   (puro, testeable con node)
src/main/ai/       ollama.ts, service.ts, store.ts, ipc.ts, tools/
src/renderer/ai/   vistas y hooks
scripts/test-ai-*.mjs
```

## Regla de compatibilidad

Claude Code no se migra a la abstracción en el MVP. `assistant.ts`, `terminal.ts` y `observe/` quedan como están; el chat local vive al lado.
