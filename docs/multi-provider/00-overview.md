# Milestone 0.5 — Varios proveedores de IA

Autonomous Mode puede ejecutar el mismo loop con **Claude Code CLI** o con **Ollama local**, o crear proyectos sin IA.
MateIDE planifica, asigna, pide permisos, valida, corrige y decide el final; el proveedor solo responde o edita los
archivos que se le asignan.

Estado al 2026-12-28: probado con un CLI de Claude **simulado** y con la detección real. No se hizo ninguna inferencia
real con Claude ni con Ollama con este código.

La modalidad principal es la [terminal nativa](13-native-terminal.md); el loop con `claude -p` queda como alternativa
experimental. Las dos usan solo la suscripción ([12](12-billing-policy.md)). Según
[Anthropic](https://support.claude.com/es/articles/15036540-usa-el-claude-agent-sdk-con-tu-plan-de-claude), con la sesión de
un plan `claude -p` descuenta de los límites de la suscripción.

## Antes de distribuir MateIDE

La documentación legal de Claude Code (https://code.claude.com/docs/en/legal-and-compliance) indica que los productos de
terceros deben autenticar con API key y que no pueden enviar pedidos con credenciales de planes Free, Pro o Max en
nombre de sus usuarios. También indica que nada impide que una persona inicie sesión en el binario oficial sin modificar
con su propia suscripción. MateIDE hoy hace esto último: ejecuta la CLI instalada, sin tocar credenciales. Si se publica
como producto, conviene revisar ese punto con Anthropic.
