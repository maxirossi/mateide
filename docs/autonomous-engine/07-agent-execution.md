# Ejecución de agentes (PROPOSED)

```mermaid
sequenceDiagram
  participant E as Engine
  participant B as Budget+Billing
  participant X as Executor
  participant P as Claude -p
  participant S as Sandbox
  E->>B: autorizar(invocación)
  B-->>E: ok / BLOCKED
  E->>X: tarea + referencias + esquema + herramientas
  X->>E: registrar invocación (antes de lanzar)
  X->>P: spawn sin shell, prompt por stdin
  P-->>X: stream-json
  P-->>X: result + structured_output
  X->>E: AgentResult, uso, nueva revisión
  E->>S: tests sobre la revisión
  S-->>E: TestResult
```

- Argumentos: los de `claudeArgs` más `--session-id <uuid>`; persistir sesión solo si se va a reanudar (`fix` del mismo autor).
- Herramientas por rol: escritura `Read,Glob,Grep,Edit,Write`; revisión `Read,Glob,Grep`. **Nadie recibe Bash**: los comandos los corre MateIDE.
- Fin: `result` + código 0 + esquema válido. Falta de `structured_output` = fallo, un reintento.
- Detención: SIGINT, esperar 5 s, SIGKILL al grupo (hoy es SIGKILL directo).
- Límite de cuota: `PAUSED(usage_limit)` con `resetsAt`; no se reintenta en bucle ni se cambia de proveedor.
- Archivos fuera de la tarea: se detectan comparando revisiones; la entrega se rechaza o queda como hallazgo.
