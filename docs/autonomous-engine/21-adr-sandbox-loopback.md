# ADR: backend de sandbox con loopback aislado

**Estado: PENDIENTE.** Decidido por ahora (2026-12-28): tests HTTP en proceso, sin sockets; el sandbox no cambia.

## Contexto
Este equipo no permite crear un espacio de red sin administrador (`implementation/m4-1/02-sandbox-spike.md`).

## Punto de extensión
`CapableSandbox.capabilities()` en `src/autonomous/capabilities.ts`. Un backend nuevo devuelve `loopback: true`, `sockets: true` y habilita `INTEGRATION_HTTP`; planner, arquitecto, QA y gates se adaptan sin cambios.

## Condiciones para aceptarlo
- Opcional, activado por la persona con una configuración de sistema que instala ella (p. ej. un perfil AppArmor de un lanzador propio). MateIDE no usa sudo ni cambia nada global.
- Debe superar la sonda del spike: loopback propio, sin servicios del host, sin ruta externa.
- Si la sonda falla, vuelve al backend actual. Nunca ejecuta fuera del sandbox.

## Sin resolver
Forma de instalación y desinstalación, soporte por distribución, limpieza de procesos dentro del espacio de red.
