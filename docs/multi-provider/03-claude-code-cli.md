# Claude Code CLI

Detección (sin inferencia): busca `claude`, corre `--version`, `--help` y `auth status`, y exige las flags que usa. De la
autenticación solo conserva `loggedIn` y `authMethod`. No lee credenciales.

Cada llamada es un proceso nuevo, sin shell, con el pedido por stdin:

```
claude -p --output-format stream-json --verbose --restricted --safe-mode --strict-mcp-config
  --disable-slash-commands --no-session-persistence --permission-mode dontAsk --tools <lista>
  --allowedTools <lista> --disallowedTools mcp__* --max-turns N --append-system-prompt <agente>
  [--model M] [--json-schema S] [--max-budget-usd X]
```

- `--restricted` quita Bash y limita los archivos a la carpeta de trabajo; `--safe-mode` ignora CLAUDE.md, hooks,
  plugins y MCP. No se usa `--dangerously-skip-permissions`.
- Roles que solo leen: sin herramientas y con `--json-schema` cuando el motor espera JSON.
- Developer y especialistas: `Read, Glob, Grep, Edit, Write` sobre una **copia** temporal del proyecto. MateIDE toma solo
  los archivos asignados y los escribe con su herramienta `write_file`, con sus permisos. Los borrados no se trasladan.
- Claude no ejecuta comandos ni pruebas: las validaciones las corre MateIDE en su sandbox.
- El proceso se mata (con su grupo) al cancelar, al vencer el plazo o al llegar a 90 °C.

`--max-turns` no figura en `--help` de la 2.1.358; sí en la referencia oficial. La forma de `usage` y `num_turns` del
evento `result` no está documentada en las páginas consultadas: el parser la lee de forma defensiva.
