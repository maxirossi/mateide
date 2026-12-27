# Auditoría visual

Sobre las capturas de `artifacts/screenshots/` (27/12/2026). Revisión manual de una muestra en hojas de contacto, más una medición automática de desborde horizontal y botones cortados (sin hallazgos). No es un rediseño.

## Críticos
Ninguno observado.

## Altos
- **El pie del menú lateral queda fuera de pantalla** con un repo abierto a 1440×900: Tema, Idioma y Acerca de requieren scroll. El botón "Nuevo proyecto" y la entrada "Autonomous Mode" agregados ahora lo empeoran.

## Medios
- Dos bloques parecidos en Agentes: "Agentes MateIDE" (para Claude Code) y "Catálogo nativo de MateIDE".
- El catálogo nativo queda al final de Agentes, debajo del pliegue.
- Un proyecto recién creado con agentes muestra el aviso "Este repo no tiene agentes" (se refiere a `.claude/agents/`).
- Sin repo, casi todas las secciones muestran la misma pantalla vacía aunque el menú parezca activo; en GitHub se apila sobre el contenido de la sección.
- Estados vacíos inconsistentes: Flujos y Memoria en rojo como si fueran errores; Gasto de tokens e Historial como aviso amarillo; varias sin título.
- La pantalla de bienvenida tiene mucho espacio vacío.
- Nombres y descripciones de plantillas y agentes solo en inglés.
- El selector "Ordenar por" del Catálogo se ve vacío.

## Bajos
- Terminología mezclada: Mission Control, Decision Center, Live Tasks, Workspaces, Autonomous Mode junto a nombres en español; "Git y ramas" en el menú y "Git" en el título.
- Acción principal con estilos distintos (Notas usa botón relleno; el resto, borde).
- GitHub muestra el mensaje de `gh` en inglés.
- El estado de agentes y tareas usa identificadores en inglés (`idle`, `passed`), por decisión.

## Estados no capturados
- Configuración: no existe esa pantalla.
- GitHub con sesión, sesiones de Claude, decisiones y notas con datos: requerirían cuentas o historial reales.
