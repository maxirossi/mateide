# Política `subscription-only`

`src/billing/claudeBillingPolicy.ts` (`ClaudeBillingPolicy`). Todo proceso de Claude que MateIDE inicia pasa por ahí:
Autonomous Mode, Asistente, Diagramas, Base de datos y los comandos `claude` que MateIDE escribe en la terminal.
Ante la duda, bloquea.

| Exige | Bloquea |
|---|---|
| sesión `claude.ai`, proveedor `firstParty`, plan Pro, Max o Team | API keys, tokens, URL alternativas, Bedrock, Vertex, Foundry |
| tu confirmación de que los créditos de uso están apagados | `apiKeyHelper` o `env` de credenciales en settings (usuario, proyecto, administrados) |

- Muestra solo nombres de variables, nunca valores. No lee archivos de credenciales ni modifica configuración.
- La confirmación se pide con un diálogo nativo, se guarda en `userData/billing/claude.json` con un hash de la cuenta y se
  borra si cambia la cuenta o aparece una credencial alternativa. Se revoca en **Salud** o en Autonomous Mode.
- En las terminales se revisa también el entorno de tu shell interactiva (lo que agreguen `.bashrc` o `.profile`).
- Si durante una ejecución la CLI informa API key o créditos activos, se mata el proceso y se borra la confirmación.

## Lo que no puede garantizar

- **Los créditos de uso no se pueden comprobar desde la CLI.** La garantía real está en tenerlos apagados en tu cuenta.
- El corte durante la ejecución es un respaldo: el primer pedido pudo haber salido.
- Lo que escribas vos en una terminal, y un `claude` abierto fuera de MateIDE, no pasan por la política.
- Un `alias claude=…` propio no se detecta.
