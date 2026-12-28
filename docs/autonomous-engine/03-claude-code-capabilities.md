# Control efectivo de Claude Code

Fuentes: `claude --help` y `claude agents --help` de 2.1.358, y docs oficiales en `code.claude.com/docs/en/` (`headless`, `cli-reference`, `hooks`, `sub-agents`, `agent-view`, `authentication`, `legal-and-compliance`, `checkpointing`, `sandboxing`, `statusline`) más el artículo de soporte 15036540 (act. 2026-10-07), leídos el 2026-12-28. SUPPORTED significa documentado o presente en la ayuda; lo probado con inferencia real figura en la última sección.

| Capacidad | Estado | Cómo | Evidencia y límites |
|---|---|---|---|
| Iniciar programáticamente | SUPPORTED | `claude -p`, prompt por stdin; `--bg` | ayuda; docs headless |
| Delegar una tarea individual | SUPPORTED | Una invocación `-p` por tarea con `--append-system-prompt` o `--agent`/`--agents` | ayuda |
| Forzar qué subagente usa la sesión interactiva | UNSUPPORTED | El modelo decide; un hook puede negar, no elegir | docs hooks / sub-agents |
| Detectar finalización | SUPPORTED | salida del proceso + evento `result` | `stream-json.ts:127` |
| Resultados estructurados | SUPPORTED | `--json-schema` → `structured_output`; puede faltar (p. ej. rechazo) | docs headless |
| Detectar errores | PARTIALLY_SUPPORTED | `is_error`, `subtype`, código de salida, `system/api_retry.error` | `subtype` puede decir `success` con `is_error: true` |
| Detener | SUPPORTED | SIGINT cierra el turno; SIGTERM sale con 143 sin resultado; `claude stop` para `--bg` | docs headless |
| Reanudar | SUPPORTED | `--session-id`, `--resume`, `--fork-session` | requiere persistencia (no `--no-session-persistence`) |
| Controlar contexto | PARTIALLY_SUPPORTED | sesión nueva, `--tools`, `--autocompact` (≥100k), `--system-prompt` | no se puede fijar qué entra turno a turno |
| Límite de turnos | PARTIALLY_SUPPORTED | `--max-turns` | está en docs; **no figura en `--help` de 2.1.358**: verificar |
| Límite de gasto | PARTIALLY_SUPPORTED | `--max-budget-usd` | estimación local en USD; no es cuota de suscripción |
| Límite duro de tokens | UNSUPPORTED | MateIDE cuenta `usage` y mata el proceso | se excede en hasta un turno (INFERRED) |
| Cuota restante | PARTIALLY_SUPPORTED | eventos de límite; `rate_limits` en statusline (interactivo, Pro/Max) | en `-p` solo se ve al chocar o por aviso (UNKNOWN) |
| Permisos | SUPPORTED | `--permission-mode dontAsk`, `--tools`, `--allowedTools`, `--disallowedTools`, `--permission-prompt-tool` | |
| Confinar archivos al workspace | PARTIALLY_SUPPORTED | `--restricted` | confina herramientas de archivo y quita Bash; no es un sandbox del sistema |
| Hooks en `-p` | PARTIALLY_SUPPORTED | `PreToolUse` puede bloquear; con `--restricted` solo vía `--settings` o managed | combinación probada (fase 0); `--safe-mode` los desactiva. Un hook que expira no bloquea salvo `onFailure: "block"` |
| Deshacer cambios | PARTIALLY_SUPPORTED | checkpoints de Claude no cubren Bash ni la mayoría de subagentes | usar instantáneas propias |
| Estado de sesiones en segundo plano | SUPPORTED | `claude agents --json` | docs agent-view |
| Observar tokens y herramientas | SUPPORTED | `stream-json`; transcripts | el formato de transcripts no es contrato |
| Usar la suscripción con `-p` | SUPPORTED hoy | login propio en el binario oficial | artículo 15036540; `--bare` no la usa y será el defecto |
| Distribuir el producto con esto | UNKNOWN | — | ver 00 |

## Observable contra controlable
| | Modo interactivo (terminal) | Modo `-p` por tarea |
|---|---|---|
| Elegir tarea y agente | No | Sí |
| Orden y cierre | No | Sí (MateIDE) |
| Observar herramientas y tokens | Sí (hooks, transcripts) | Sí (stream) |
| Interrumpir | La persona | MateIDE |
| Bloquear una herramienta | Hook | Opciones y hook |

## Fase 0: pruebas reales (2026-12-28, autorizadas, Haiku, suscripción Max 5x) — VERIFIED

La política de billing aprobó las dos antes de lanzar (sin API key, usage credits confirmados como apagados por el usuario). Una sola muestra de cada una.

| Prueba | Resultado | Uso |
|---|---|---|
| 1. `ClaudeCodeProvider.execute` sin cambios, herramienta `Read`, `--json-schema`, `--max-turns 4` | completó; `structured_output` correcto; `usage`, `session_id` y modelo reportados | 3 turnos, ≈8,8k tokens, 2,7 s |
| 2. Mismos argumentos sin `--safe-mode` y con `--settings` (hook `PreToolUse`) | el hook corrió en las 3 lecturas y bloqueó la prohibida; leer fuera de la carpeta fue denegado; el hook de `.claude/settings.json` del proyecto **no** corrió; código de salida 0 | 5 turnos, ≈10,1k tokens, 4,1 s |

Consecuencias:
- La combinación `--restricted` + `--settings` sirve para poner guardias propias: pasa de UNKNOWN a SUPPORTED.
- `--max-turns` fue aceptado por 2.1.358 (no se probó que corte al llegar al límite).
- **INFERRED**: el `CLAUDE.md` del proyecto no se cargó (su instrucción no se cumplió). MateIDE debe entregar las convenciones (`AGENTS.md`) en el paquete de contexto.
- Las denegaciones llegan en `permission_denials` y como herramienta fallida.

Sin probar todavía: reanudar, interrumpir, corte por turnos, avisos de cuota, herramientas de escritura y modelos mayores.
