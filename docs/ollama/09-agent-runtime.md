# 09 · Sistema de agentes

**[V]** verificado · **[H]** hipótesis · **[P]** propuesta.

## Qué hay hoy **[V]**

Un agente es `<repo>/.claude/agents/<name>.md`. MateIDE lo lista (`src/main/agents.ts:24-41`) y lo ejecuta escribiendo `claude --agent <name>` en una terminal. El bucle, las herramientas y la delegación son de Claude Code. No hay scheduler, mensajería, dependencias, presupuestos ni control de conflictos.

Se reutiliza el **formato de rol** y el **modelo de observación** (`ObservedSession`, `shared.ts:816`), no la ejecución.

## Perfil de agente **[P]**

El `.md` sigue siendo la definición del rol. La ejecución se configura aparte, en `ai-config.json`, para no depender de cómo Claude Code trata claves desconocidas del frontmatter.

```ts
export interface AgentProfile {
  id: string;
  name: string; role: string;
  agentFile: string | null;          // .claude/agents/<name>.md
  runtime: "claude-code" | "mate";
  provider: "ollama" | null;         // null = Claude Code's own configuration
  model: string | null;
  systemPrompt: string | null;
  allowedTools: string[];
  autonomy: "read-only" | "ask-each-write" | "auto-in-worktree";
  workspaceId: string | null;
  contextWindow: number;
  memory: "none" | "conversation";
  limits: { tokenBudget: number; maxIterations: number; timeoutMs: number };
}
```

| Ejemplo | Runtime | Modelo |
|---|---|---|
| Software Architect | `claude-code` | el configurado en Claude |
| Backend Developer | `mate` | `qwen2.5-coder:7b` (no instalado; verificar que sus tool calls funcionen en Ollama **[H]**) |
| Technical Writer | `mate` | `llama3.2` |

QA, DevOps, Frontend y Code Reviewer son perfiles del mismo tipo.

## Bucle de MateRuntime

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  running --> waiting_approval: tool con permiso
  waiting_approval --> running: aprobada o rechazada
  running --> running: resultado de tool
  running --> done
  running --> failed: error, timeout, presupuesto o iteraciones
  running --> cancelled
  queued --> cancelled
```

El presupuesto se controla antes de cada request (con estimación) y después (con lo reportado).

## Orquestación **[P]**

```ts
export interface Task {
  id: string; agentId: string; prompt: string;
  dependsOn: string[];
  inputs: { fromTask: string; kind: "result" | "files" }[];
  tokenBudget: number; retries: number;
}
```

- Un plan es un grafo acíclico de tareas. El usuario lo ve y lo aprueba antes de ejecutar; un modelo puede proponerlo, no lanzarlo.
- Secuencial y paralelo salen del mismo grafo.
- Delegación: tool `send_message_to_agent`, con profundidad máxima 1 al principio.
- Comunicación por **resultados explícitos**, no contexto compartido implícito.
- Cancelación individual (`AbortController` por run) y global.
- Reintentos solo ante errores transitorios, y sin repetir escrituras ya aplicadas.
- Registro de eventos y decisiones en `ai.sqlite`; se publica como `ObservedSession` para Live Tasks, Mission Control y notificaciones.

## Claude y Ollama juntos

MateIDE es el mediador: no hay canal directo entre ellos.

- Ollama → Claude: MateIDE prepara el texto y el usuario confirma el envío, porque sale del equipo. Se entrega a una sesión de terminal (`TerminalPanel.send`, `Terminal.tsx:829` **[V]**) o a un `claude -p`.
- Claude → Ollama: el resultado se toma del transcript o del JSON de `claude -p`.
- Para que Claude pida ayuda a un agente local haría falta que MateIDE exponga un servidor MCP. Es una fase posterior y no está diseñado en detalle.
- El envío pegando texto en una terminal no tiene confirmación de fin. Para orquestar de forma confiable, usar `claude -p` (no interactivo).

## Conflictos de archivos

1. **Un worktree por agente que escribe** (`workspaces.ts` **[V]** ya los administra). Es la defensa principal.
2. Dentro de un mismo árbol: lease por archivo (un solo escritor).
3. Escritura optimista: cada edición lleva el hash leído; si cambió, se rechaza y se relee.
4. La integración es por diff y merge revisados por el usuario.

Los leases no frenan a Claude Code ni a una persona editando: por eso el hash y el worktree.

## Scheduler y hardware

- Concurrencia de inferencia local: **1** por defecto (`OLLAMA_NUM_PARALLEL` es 1 fuera de MLX).
- En equipos sin GPU: un modelo cargado atendiendo varios agentes lógicos en cola. Agrupar por modelo y `num_ctx` para evitar recargas.
- No cargar un segundo modelo si la estimación de memoria no alcanza.
- Los agentes `claude-code` remotos corren en paralelo sin competir por la inferencia local.
