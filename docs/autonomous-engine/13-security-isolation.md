# Seguridad y aislamiento

| Objetivo | Mecanismo | Estado |
|---|---|---|
| Solo el workspace autorizado | `validateWorkspace`, `safePath`; `--restricted` para Claude | VERIFIED motor; documentado para Claude |
| Archivos sensibles | `isProtected` (AGENTS/CLAUDE.md); ampliar a `.env*`, claves, `.git`, `.claude`, `.mateide` | PROPOSED |
| Sin comandos destructivos | ningún agente con Bash; comandos fijos del motor en sandbox, sin shell | PROPOSED (ya así en el motor) |
| Permisos por agente | `PermissionManager`, `allowedTools` | VERIFIED |
| Nadie aprueba lo suyo | el gate compara autores de la revisión con el revisor | PROPOSED |
| Contenido no confiable | se entrega como datos; las transiciones no leen texto libre | PROPOSED |
| No manipular validaciones | resultados solo los escribe el motor; tests de QA fuera del workspace con hash; G4; tests ejecutados sobre una copia | parcial VERIFIED |

## Red en el sandbox
Hoy seccomp quita los sockets. **PROPOSED**: permitir solo `AF_INET/SOCK_STREAM` y usar reglas TCP de Landlock (el lanzador ya exige ABI ≥ 6) limitadas a puertos locales del test. Límite: Landlock filtra por puerto, no por dirección, así que no garantiza "solo loopback". Alternativa más simple: mantener sin red y exigir tests en proceso. Decidirlo con un spike; no relajar el sandbox sin esa prueba.

## Lo que no se aísla
El proceso `claude` corre con tu usuario (necesita su login y red). Sus herramientas las limita Claude Code, no MateIDE. No leer credenciales, no `--dangerously-skip-permissions`, no `bypassPermissions`. El sandbox de Bash de Claude no es una frontera de seguridad según su documentación.

## Actualización M4.1
El spike descarta las reglas TCP de Landlock (filtran puertos, no direcciones) y encuentra los namespaces no disponibles: **UNSUPPORTED**. El sandbox no cambió. Ver `implementation/m4-1/02-sandbox-spike.md`.
